// PS5Upload Play - Play Rooms on the TV (docs/ROOMS.md): the Join list (Your friends' rooms,
// Shared with you, Nearby, Public rooms), Details, the filter sheet, the on-screen keyboard, the
// responsibility notice, Thanks & Support, the first-run guide and the controls. Controller-first:
// ✕ choose, ○ back, △ the screen's second sheet, □ the secondary action, L1/R1 sorts and pages.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include "../../third_party/qrcodegen/qrcodegen.h"
#include "../core/json.hpp"
#include "../core/notice.hpp"
#include "../ui/i18n.hpp"
#include "log.hpp"
#include "platform.hpp"
#include "route_pick.hpp"
#include "route_ui.hpp"

#include <cstdio>
#include <cstring>

namespace play
{
namespace
{
using ui::Canvas;
using ui::Font;
using ui::S;
using ui::tr;
namespace col = ui::color;
namespace pad = proto::pad;

constexpr int kLeft = 140, kTop = 96;
constexpr std::uint32_t kUp = pad::kUp, kDown = pad::kDown, kLeftB = pad::kLeft, kRight = pad::kRight;
constexpr std::uint64_t kFocusUs = 1000000; // a card focused this long fetches its Details
constexpr const char *kKofi = "https://ko-fi.com/B0B81S0WUA";
constexpr const char *kThanksPage = "https://ps5upload.phantomptr.com/#thanks";

enum : int
{
    G_CROSS = static_cast<int>(Canvas::Glyph::cross),
    G_CIRCLE = static_cast<int>(Canvas::Glyph::circle),
    G_SQUARE = static_cast<int>(Canvas::Glyph::square),
    G_TRIANGLE = static_cast<int>(Canvas::Glyph::triangle),
    G_OPTIONS = static_cast<int>(Canvas::Glyph::options),
    G_L1 = static_cast<int>(Canvas::Glyph::l1),
    G_R1 = static_cast<int>(Canvas::Glyph::r1),
};

// "Filter" and, while any is on, "Filters on (N)" beside it (the empty list then says the filters
// hide rooms, not that there are none).
void filter_label(const rooms::Filter &f, char *out, std::size_t cap) noexcept
{
    const int n = f.count();
    if (!n)
    {
        std::snprintf(out, cap, "%s", tr(S::flt_title));
        return;
    }
    char on[64];
    std::snprintf(on, sizeof on, tr(S::flt_on), n);
    std::snprintf(out, cap, "%s · %s", tr(S::flt_title), on);
}

int clampi(int v, int lo, int hi) noexcept
{
    return v < lo ? lo : v > hi ? hi : v;
}

S sort_label(rooms::Sort s) noexcept
{
    switch (s)
    {
    case rooms::Sort::latency: return S::sort_latency;
    case rooms::Sort::game: return S::sort_game;
    case rooms::Sort::players: return S::sort_players;
    case rooms::Sort::space: return S::sort_space;
    case rooms::Sort::newest: return S::sort_newest;
    default: return S::sort_best;
    }
}

S group_label(rooms::Group g) noexcept
{
    switch (g)
    {
    case rooms::Group::friends: return S::grp_friends;
    case rooms::Group::shared: return S::grp_shared;
    case rooms::Group::nearby: return S::grp_nearby;
    default: return S::grp_public;
    }
}

void card_key(const rooms::Card &k, char *out, std::size_t cap) noexcept
{
    if (k.room[0])
        std::snprintf(out, cap, "%s", k.room);
    else
        std::snprintf(out, cap, "%d:%s:%u", static_cast<int>(k.group), k.addr, static_cast<unsigned>(k.port));
}

// Details were read for this card (RoomsNet::details' key: the room, or a nearby game's address).
bool detail_of(const RoomsNet::View &v, const rooms::Card &k) noexcept
{
    if (v.detail != RoomsNet::Detail::ok || !v.detail_key[0])
        return false;
    char key[72];
    if (k.room[0])
        std::snprintf(key, sizeof key, "%s", k.room);
    else
        std::snprintf(key, sizeof key, "%s:%u", k.addr, static_cast<unsigned>(k.port));
    return !std::strcmp(key, v.detail_key);
}

// What names a row of the Join list (stay::Kept): the room or the nearby game of a card, or which
// of the rows below the cards it is ("More rooms", "Try again", the code, the address).
template <class Item> void join_key(const Item &it, char *out, std::size_t cap) noexcept
{
    if (it.kind == Item::locked)
    {
        std::snprintf(out, cap, "locked|%s", it.l.lid);
        return;
    }
    if (it.kind != Item::card)
    {
        std::snprintf(out, cap, "row%d", static_cast<int>(it.kind));
        return;
    }
    char k[72];
    card_key(it.c, k, sizeof k);
    std::snprintf(out, cap, "card|%s", k);
}

std::uint32_t bar_colour(int bars) noexcept
{
    return bars >= 3 ? col::good : bars == 2 ? col::warn : bars == 1 ? col::bad : col::muted;
}

// A region's words (the hub's 12 region words); null for anything else.
const char *region_text(const char *r) noexcept
{
    static const struct
    {
        const char *word;
        S s;
    } kRegions[] = {
        {"na-west", S::region_na_west},       {"na-east", S::region_na_east},       {"central-am", S::region_central_am},
        {"south-am", S::region_south_am},     {"eu-west", S::region_eu_west},       {"eu-east", S::region_eu_east},
        {"middle-east", S::region_middle_east}, {"africa", S::region_africa},       {"asia-south", S::region_asia_south},
        {"asia-east", S::region_asia_east},   {"asia-se", S::region_asia_se},       {"oceania", S::region_oceania},
    };
    for (const auto &x : kRegions)
        if (r && !std::strcmp(r, x.word))
            return tr(x.s);
    return nullptr;
}

// How long a room has been open: "Open for 25 min", "Open for 2 h 5 min".
void open_for(int age_s, char *out, std::size_t cap) noexcept
{
    const int min = age_s < 0 ? 0 : age_s / 60;
    if (min < 60)
        std::snprintf(out, cap, tr(S::card_open_min), min);
    else
        std::snprintf(out, cap, tr(S::card_open_h), min / 60, min % 60);
}

// " · " between the facts of a card line, only once something is there.
void add_fact(char *line, std::size_t cap, const char *fact) noexcept
{
    if (!fact || !*fact)
        return;
    const std::size_t o = std::strlen(line);
    if (o + 4 >= cap)
        return;
    std::snprintf(line + o, cap - o, "%s%s", o ? " · " : "", fact);
}

// A padlock: the shackle over the body, `s` pixels tall.
void draw_lock(Canvas &c, int x, int y, int s, std::uint32_t colour) noexcept
{
    const int bw = s * 3 / 4, bh = s * 9 / 16, t = s / 10 > 2 ? s / 10 : 2;
    const int sw = bw * 5 / 8;
    c.round_frame(x + (bw - sw) / 2, y, sw, s * 5 / 8, sw / 2, t, colour);
    c.round_rect(x, y + s - bh, bw, bh, s / 10, colour);
}

// The square on the left of a card: the game's first letter on a grey of its own (the same game
// has the same grey on every card), or a padlock for a private room.
void draw_tile(Canvas &c, int x, int y, int s, const char *title, const char *id, bool locked, bool dim) noexcept
{
    if (locked)
    {
        c.round_rect(x, y, s, s, 16, col::panel_hi, 255);
        draw_lock(c, x + s / 2 - s * 3 / 16, y + s / 2 - s / 4, s / 2, col::muted);
        return;
    }
    std::uint32_t h = 2166136261u;
    for (const char *p = id && *id ? id : title; p && *p; ++p)
        h = (h ^ static_cast<unsigned char>(*p)) * 16777619u;
    // a grey of its own (the app's look is black and white)
    const unsigned g = 0x3c + h % 0x30;
    c.round_rect(x, y, s, s, 16, ui::rgb(g, g, g + 4), dim ? 140 : 230);
    char letter[8] = {};
    if (title && *title)
    {
        // the first character, whole (UTF-8)
        std::size_t n = 1;
        while (title[n] && (static_cast<unsigned char>(title[n]) & 0xC0) == 0x80 && n < 4)
            ++n;
        std::memcpy(letter, title, n);
        if (letter[0] >= 'a' && letter[0] <= 'z')
            letter[0] = static_cast<char>(letter[0] - 'a' + 'A');
    }
    else
        letter[0] = '?';
    c.text_center(Font::title, x + s / 2, y + (s - ui::font_height(Font::title)) / 2, letter, col::text);
}

// The words and colour for how this PS5 reaches a room (rooms::Reach); false: nothing to say.
bool reach_text(rooms::Reach r, char *out, std::size_t cap, std::uint32_t *colour) noexcept
{
    switch (r)
    {
    case rooms::Reach::here:
        std::snprintf(out, cap, "%s", tr(S::reach_here));
        *colour = col::good;
        return true;
    case rooms::Reach::unknown: break;
    }
    out[0] = 0;
    return false;
}
} // namespace

// ---- small pieces -----------------------------------------------------------------------------
int App::draw_bars(Canvas &c, int x, int y, int bars, bool hollow) noexcept
{
    // four bars of growing height, bottom-aligned on y + 30; filled up to `bars`
    const std::uint32_t on = bar_colour(bars);
    for (int i = 0; i < 4; ++i)
    {
        const int h = 9 + i * 7, bx = x + i * 13, by = y + 30 - h;
        if (i < bars && !hollow)
            c.fill(bx, by, 9, h, on);
        else if (i < bars)
        {
            c.fill(bx, by, 9, 2, on);
            c.fill(bx, by + h - 2, 9, 2, on);
            c.fill(bx, by, 2, h, on);
            c.fill(bx + 7, by, 2, h, on);
        }
        else
            c.fill(bx, by, 9, h, col::panel_hi);
    }
    return 4 * 13;
}

const char *App::quick_text(int id) const noexcept
{
    if (id < 1 || id > chat::kQuick)
        return "";
    return tr(static_cast<S>(static_cast<int>(S::quick_1) + id - 1));
}

void App::load_device() noexcept
{
    // This PS5's device id for rooms (16 random bytes, kept): the host shows its 4-hex tag.
    char path[160], hex[64] = {};
    std::snprintf(path, sizeof path, "%s/app_id", platform::data_dir());
    std::uint8_t id[16] = {};
    const long n = platform::read_file(path, hex, sizeof hex - 1);
    bool ok = n >= 32;
    for (int i = 0; ok && i < 16; ++i)
    {
        unsigned v = 0;
        ok = std::sscanf(hex + i * 2, "%2x", &v) == 1;
        id[i] = static_cast<std::uint8_t>(v);
    }
    if (!ok)
    {
        net::random_bytes(id, sizeof id);
        for (int i = 0; i < 16; ++i)
            std::snprintf(hex + i * 2, 3, "%02x", id[i]);
        platform::write_file(path, hex, 32);
    }
    invite::b64url(id, sizeof id, device_, sizeof device_);
    std::snprintf(app_id_, sizeof app_id_, "%.32s", hex);
}

bool App::host_auto() noexcept
{
    // 1. A grant the helper holds for an engine that already trusts this console (no code).
    helper::Grant g[4];
    const int ng = helper::api_version() >= 2 ? helper::grants(g, 4) : 0;
    if (ng > 0)
    {
        std::snprintf(addr_, sizeof addr_, "%s", g[0].addr);
        port_ = g[0].port;
        std::snprintf(engine_name_, sizeof engine_name_, "%s", g[0].name);
        std::snprintf(host_id_, sizeof host_id_, "%s", g[0].engine_id);
        std::snprintf(host_addr_, sizeof host_addr_, "%s", g[0].addr);
        host_port_ = g[0].port;
        std::snprintf(host_grant_, sizeof host_grant_, "%s", g[0].grant);
        log("app: host through %s with the helper's grant", g[0].name);
        start_host();
        go(Screen::host);
        return true;
    }
    // 2. Discovery: the engine streaming this PS5, else a paired one, else the only one that
    //    knows this PS5 (integration design F2). Nothing else is picked for the person.
    net::Answer found[8];
    int nf;
    pthread_mutex_lock(&disc_lock_);
    nf = n_found_;
    std::memcpy(found, found_, sizeof(net::Answer) * static_cast<std::size_t>(nf > 8 ? 8 : nf));
    pthread_mutex_unlock(&disc_lock_);
    int pick = -1, known = 0, known_at = -1;
    for (int i = 0; i < nf && pick < 0; ++i)
        if (found[i].info.you_streaming)
            pick = i;
    for (int i = 0; i < nf && pick < 0; ++i)
        if (found[i].info.you_paired)
            pick = i;
    for (int i = 0; i < nf; ++i)
        if (found[i].info.you_known)
            ++known, known_at = i;
    if (pick < 0 && known == 1)
        pick = known_at;
    // a remembered, paired computer that answered (by its id)
    for (int i = 0; i < nf && pick < 0; ++i)
        if (const Host *h = settings_.find_id(found[i].info.id))
            if (h->token[0])
                pick = i;
    if (pick < 0 || found[pick].tailnet)
        return false;
    net::ip_text(found[pick].ip_be, addr_);
    port_ = found[pick].info.port;
    std::snprintf(engine_name_, sizeof engine_name_, "%s", found[pick].info.name);
    std::snprintf(host_id_, sizeof host_id_, "%s", found[pick].info.id);
    std::snprintf(host_addr_, sizeof host_addr_, "%s", addr_);
    host_port_ = port_;
    log("app: host with %s (%s)", engine_name_,
        found[pick].info.you_streaming ? "streaming this PS5" : found[pick].info.you_paired ? "paired" : "knows this PS5");
    start_host();
    go(Screen::host);
    return true;
}

void App::take_intent() noexcept
{
    char what[16];
    if (fake_.on || !helper::intent(what, sizeof what))
        return;
    log("app: opened from Minion for %s", what);
    if (!std::strcmp(what, "join") || !std::strcmp(what, "rooms"))
        open_rooms();
    else if (!std::strcmp(what, "host"))
    {
        for_host_ = true;
        if (!host_auto())
            go(Screen::pick);
    }
}

void App::load_supporters() noexcept
{
    if (n_names_ || n_anonymous_)
        return;
    std::snprintf(kofi_, sizeof kofi_, "%s", kKofi);
    std::snprintf(thanks_url_, sizeof thanks_url_, "%s", kThanksPage);
    // The engine's newer list (kept when connected), else the one in the app.
    char path[160];
    std::snprintf(path, sizeof path, "%s/supporters.json", platform::data_dir());
    long n = platform::read_file(path, supporters_, sizeof supporters_ - 1);
    std::size_t len = n > 0 ? static_cast<std::size_t>(n) : 0;
    if (!len)
    {
        std::size_t al = 0;
        const std::uint8_t *d = platform::asset("supporters.json", &al);
        if (d && al < sizeof supporters_)
        {
            std::memcpy(supporters_, d, al);
            len = al;
        }
    }
    supporters_[len] = 0;
    static json::Token toks[400];
    json::Doc d(toks, 400);
    if (!len || !d.parse(supporters_, len))
        return;
    const int names = d.get(0, "names");
    n_anonymous_ = static_cast<int>(d.integer(d.get(0, "anonymous")));
    // The names in place: each string's bytes are rewritten as a terminated copy in the buffer
    // (JSON escapes only shorten text, so it fits where it was).
    for (std::uint32_t i = 0; i < d.count(names) && n_names_ < 160; ++i)
    {
        const int t = d.item(names, i);
        if (d.type(t) != json::Type::string)
            continue;
        char *at = supporters_ + d.at(static_cast<std::uint32_t>(t)).start;
        char tmp[96];
        if (!d.str(t, tmp, sizeof tmp))
            continue;
        std::memcpy(at, tmp, std::strlen(tmp) + 1);
        names_[n_names_++] = at;
    }
    const int links = d.get(0, "links");
    if (d.type(links) == json::Type::object)
    {
        char u[96];
        if (d.str(d.get(links, "kofi"), u, sizeof u) && !std::strncmp(u, "https://", 8))
            std::snprintf(kofi_, sizeof kofi_, "%s", u);
        if (d.str(d.get(links, "thanks_page"), u, sizeof u) && !std::strncmp(u, "https://", 8))
            std::snprintf(thanks_url_, sizeof thanks_url_, "%s", u);
    }
}

void App::save_resume(const GuestView &v) noexcept
{
    // Back to the game after the host restarts (or this app was closed): kept 5 minutes.
    // The way the game is played over now goes with it: a game through this home's PS5Upload (the
    // bridge) goes back through it, not to start()'s address.
    char path[160], text[512];
    std::snprintf(path, sizeof path, "%s/resume.txt", platform::data_dir());
    Resume r;
    std::snprintf(r.addr, sizeof r.addr, "%s", addr_);
    r.port = port_;
    std::snprintf(r.token, sizeof r.token, "%s", v.token);
    std::snprintf(r.path, sizeof r.path, "%s", last_extras_.path);
    std::snprintf(r.name, sizeof r.name, "%s", engine_name_[0] ? engine_name_ : v.host);
    r.at = net::wall_seconds();
    r.has_way = guest_->route_in_use(r.way);
    const std::size_t n = play::resume::write(r, text, sizeof text);
    if (n)
        platform::write_file(path, text, n);
}

bool App::load_resume() noexcept
{
    char path[160], text[512] = {};
    std::snprintf(path, sizeof path, "%s/resume.txt", platform::data_dir());
    const long n = platform::read_file(path, text, sizeof text - 1);
    resume_ = Resume{};
    if (n <= 0)
        return false;
    text[n] = 0;
    if (!play::resume::parse(text, resume_))
    {
        resume_ = Resume{};
        return false;
    }
    if (net::wall_seconds() - resume_.at > 300)
    {
        resume_ = Resume{};
        return false;
    }
    log("app: a game to go back to on %s (%llu s ago)", resume_.addr,
        static_cast<unsigned long long>(net::wall_seconds() - resume_.at));
    return true;
}

void App::clear_resume() noexcept
{
    char path[160];
    std::snprintf(path, sizeof path, "%s/resume.txt", platform::data_dir());
    platform::write_file(path, "", 0);
}

// ---- the notice -------------------------------------------------------------------------------
bool App::need_notice(int need, Pending then) noexcept
{
    if (!notice::needed(static_cast<notice::Need>(need), settings_.notice))
        return true;
    pending_ = then;
    go(Screen::notice);
    return false;
}

void App::run_pending() noexcept
{
    const Pending p = pending_;
    pending_ = Pending::none;
    switch (p)
    {
    case Pending::join_card: choose_card(pending_card_, pending_watch_); break;
    case Pending::details:
        rooms_net_->details(pending_card_);
        go(Screen::details);
        break;
    case Pending::mic:
        mic_on_ = true;
        guest_->send_mic("on");
        break;
    case Pending::host_mic:
        // back on My room: the voice link comes on again with the notice, then the mic (hv_mic_)
        hv_mic_ = true;
        if (hv_on_)
            host_->room_mic("on");
        break;
    case Pending::chat:
        // in a game: chat over the picture (TOUCHPAD + △ asked for it)
        if (streaming_ && screen_ == Screen::playing)
            chat_open(false);
        else
            open_keyboard(Kb::chat, tr(S::kb_title_chat), "", chat::kTextMax, false);
        break;
    case Pending::host_start:
        if (screen_ == Screen::host_start)
            send_host_start();
        break;
    case Pending::make_public:
    case Pending::chat_on:
    case Pending::none: break;
    }
}

void App::input_notice(std::uint32_t p) noexcept
{
    if (p & pad::kCross)
    {
        platform::blip(platform::Blip::choose);
        settings_.notice = notice::kVersion;
        save();
        log("app: the rooms notice was accepted (version %d)", notice::kVersion);
        if (depth_ > 0)
            screen_ = stack_[--depth_];
        else
            screen_ = Screen::home;
        sel_ = 0;
        run_pending();
        return;
    }
    if (p & pad::kCircle)
    {
        // Not now: those features stay off; the room still works.
        pending_ = Pending::none;
        back();
        return;
    }
    // Terms and privacy; ○ there comes back here, with what was asked for still waiting.
    if (p & pad::kTriangle)
    {
        platform::blip(platform::Blip::choose);
        go(Screen::terms);
    }
}

void App::draw_notice(Canvas &c) noexcept
{
    draw_frame(c, nullptr);
    int y = 150;
    y += c.text_wrap(Font::title, kLeft, y, 1500, tr(S::notice_title), col::text) + 36;
    y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::notice_body), col::text) + 30;
    y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::notice_parents), col::warn) + 30;
    c.text_wrap(Font::small, kLeft, y, 1500, tr(S::notice_safety), col::muted, 4);
    const int g[] = {G_CROSS, G_CIRCLE, G_TRIANGLE};
    const S l[] = {S::notice_accept, S::notice_later, S::terms_hint};
    draw_hints(c, g, l, 3);
}

// ---- terms and privacy (from the notice's △) ---------------------------------------------------
void App::input_terms(std::uint32_t p) noexcept
{
    if (p & (pad::kCircle | pad::kTriangle | pad::kCross))
        back();
}

void App::draw_terms(Canvas &c) noexcept
{
    draw_frame(c, tr(S::terms_title));
    const S lines[] = {S::terms_1, S::terms_2, S::terms_3, S::terms_4, S::terms_5};
    int y = 230;
    for (const S s : lines)
        y += c.text_wrap(Font::small, kLeft, y, 1600, tr(s), col::text, 4) + 26;
    const int g[] = {G_CIRCLE};
    const S l[] = {S::hint_back};
    draw_hints(c, g, l, 1);
}

// ---- the Join list ----------------------------------------------------------------------------
rooms::Card App::card_now(const rooms::Card &k) const noexcept
{
    rooms::Card c = k;
    if (detail_of(rv_, k))
        rooms::viewers_from_preview(c, rv_.preview);
    return c;
}

void App::open_rooms() noexcept
{
    go(Screen::rooms);
    sort_ = rooms::sort_from(settings_.sort);
    filter_.space = settings_.f_space;
    filter_.nopw = settings_.f_nopw;
    filter_.myver = settings_.f_myver;
    filter_.near = settings_.f_near;
    filter_.watch = settings_.f_watch;
    filter_.open = settings_.f_open;
    std::snprintf(filter_.lang, sizeof filter_.lang, "%s", settings_.f_lang);
    rooms_tab_ = settings_.rooms_private ? rooms::Tab::priv : rooms::Tab::pub;
    if (!fake_.on)
    {
        rooms_net_->start();
        rooms_net_->refresh(rooms_tab_, sort_, filter_);
    }
    focus_key_[0] = 0;
    // Back to the row it was on when it was left, once the list has come (join_restore); until
    // then the cursor waits on "Enter a code", never on a stranger's room.
    join_restoring_ = join_left_.key[0] != 0;
    if (!settings_.rooms_intro)
    {
        settings_.rooms_intro = true;
        save();
        std::snprintf(note_, sizeof note_, "%s", tr(S::rooms_intro));
        note_until_ = net::now_us() + 6000000;
    }
}

bool App::rooms_list_is_tab() const noexcept
{
    // (the screenshots' made-up list stands for both tabs)
    return fake_.on || rv_.list.priv == (rooms_tab_ == rooms::Tab::priv);
}

void App::switch_rooms_tab(rooms::Tab t) noexcept
{
    if (t == rooms_tab_)
    {
        platform::blip(platform::Blip::bad);
        return;
    }
    rooms_tab_ = t;
    settings_.rooms_private = t == rooms::Tab::priv;
    save();
    // the other tab's rows are other rooms: the cursor goes to the bar, on the button it was last on
    sel_ = join_bar_;
    kept_ = stay::Kept{};
    join_left_ = stay::Kept{};
    join_restoring_ = false;
    pick_key_[0] = 0;
    pick_watch_ = false;
    focus_key_[0] = 0;
    if (!fake_.on && rooms_net_)
    {
        rooms_net_->clear_details();
        rooms_net_->refresh(rooms_tab_, sort_, filter_);
    }
    platform::blip(platform::Blip::move);
}

int App::join_items(JoinItem *out, int cap) noexcept
{
    int n = 0;
    // 0. The bar: Enter a code, Type an address (always there, above the list)
    out[n++].kind = JoinItem::code;
    out[n++].kind = JoinItem::address;
    const RoomsNet::View &v = rv_;
    const bool mine = rooms_list_is_tab();
    if (rooms_tab_ == rooms::Tab::priv)
    {
        // The Private tab: the locked cards of private and Friends rooms, in the hub's order. Never
        // a card: nothing here can be joined. A friend's room shown in full on Public is not
        // shown again locked. (A hub from before the tabs sends public rooms too: left out.)
        for (int i = 0; mine && i < v.list.n_locked && n < cap - 1; ++i)
        {
            const rooms::Locked &l = v.list.locked[i];
            if (rooms::friend_has(l, v.friends, v.n_friends))
                continue;
            out[n].kind = JoinItem::locked;
            out[n++].l = l;
        }
        if (v.state == RoomsNet::State::unreachable)
            out[n++].kind = JoinItem::retry;
        else if (mine && v.list.next > 0)
            out[n++].kind = JoinItem::more;
        return n;
    }
    // (a card says what its host's preview said about viewers once Details has read it: a game
    // nearby has nothing else that does)
    auto add = [&](const rooms::Card &k) {
        if (n < cap - 2)
        {
            out[n].kind = JoinItem::card;
            out[n++].c = card_now(k);
        }
    };
    // 1. Your friends' rooms (never paged away)
    for (int i = 0; i < v.n_friends; ++i)
    {
        rooms::Card k = v.friends[i];
        k.group = rooms::Group::friends;
        if (!std::strcmp(v.detail_key, k.room) && v.measured_ms >= 0)
            k.measured_ms = v.measured_ms;
        for (const auto &f : friends_.list)
            if (f.addr[0] && !std::strcmp(f.lobby, k.room))
            {
                k.history_ms = f.last_rtt();
                if (!k.host[0])
                    std::snprintf(k.host, sizeof k.host, "%s", f.name);
            }
        add(k);
    }
    // 2. Shared with you (a pushed invite, for a while)
    if (has_invite_ && net::now_us() < invite_until_)
    {
        rooms::Card k;
        k.group = rooms::Group::shared;
        std::snprintf(k.from, sizeof k.from, "%s", invite_.name[0] ? invite_.name : tr(S::host_friend));
        std::snprintf(k.host, sizeof k.host, "%s", k.from);
        k.proto = rooms::kProto;
        add(k);
    }
    // 3. Nearby (discovery: a Play Together open on this network)
    net::Answer found[8];
    int nf;
    pthread_mutex_lock(&disc_lock_);
    nf = fake_.on ? fake_.found : n_found_;
    std::memcpy(found, fake_.on ? fake_.answers : found_, sizeof(net::Answer) * static_cast<std::size_t>(nf > 8 ? 8 : nf));
    pthread_mutex_unlock(&disc_lock_);
    for (int i = 0; i < nf; ++i)
    {
        if (found[i].tailnet || found[i].info.together <= 0)
            continue;
        rooms::Card k;
        k.group = rooms::Group::nearby;
        net::ip_text(found[i].ip_be, k.addr);
        k.port = found[i].info.port;
        std::snprintf(k.host, sizeof k.host, "%s", found[i].info.name[0] ? found[i].info.name : k.addr);
        k.proto = rooms::kProto;
        k.cap_preview = true;
        if (const Friend *f = friends_.find(k.addr, k.port))
            k.history_ms = f->last_rtt();
        add(k);
    }
    // 4. Public rooms: the hub's order, sorted here (L1/R1 sort the list this PS5 has, no new
    // ask) with what this PS5 knows (the last games with a host), and filtered: "Close to you"
    // goes by a measured Details ping first. That ping is shown but never moves the card under
    // the cursor in the sort.
    static rooms::Card pub[rooms::List::kMax];
    int np = 0;
    for (int i = 0; mine && i < v.list.n; ++i)
    {
        rooms::Card k = v.list.cards[i];
        k.group = rooms::Group::pub;
        for (const auto &f : friends_.list)
            if (f.addr[0] && f.lobby[0] && !std::strcmp(f.lobby, k.room))
                k.history_ms = f.last_rtt();
        rooms::Card seen = k;
        if (!std::strcmp(v.detail_key, k.room) && v.measured_ms >= 0)
            seen.measured_ms = v.measured_ms;
        if (rooms::passes(seen, filter_))
            pub[np++] = k;
    }
    rooms::sort(pub, np, sort_);
    for (int i = 0; i < np; ++i)
    {
        if (!std::strcmp(v.detail_key, pub[i].room) && v.measured_ms >= 0)
            pub[i].measured_ms = v.measured_ms;
        add(pub[i]);
    }
    // (the locked cards are the Private tab's)
    if (v.state == RoomsNet::State::unreachable)
        out[n++].kind = JoinItem::retry;
    else if (mine && v.list.next > 0)
        out[n++].kind = JoinItem::more;
    return n;
}

void App::join_restore(const JoinItem *items, int n) noexcept
{
    if (!join_restoring_)
        return;
    const RoomsNet::State st = rv_.state;
    if (st == RoomsNet::State::idle || st == RoomsNet::State::loading)
        return; // not yet: the row may still come
    join_restoring_ = false;
    const auto key_of = [&](int i, char *out, std::size_t cap) { join_key(items[i], out, cap); };
    bool found = false;
    const int at = stay::back_to_row(join_left_, static_cast<int>(Screen::rooms), n, sel_, key_of, &found);
    if (found)
    {
        sel_ = at;
        stay::mark_row(kept_, static_cast<int>(Screen::rooms), sel_, n, key_of);
    }
}

void App::fake_join_key(char *out, std::size_t cap) noexcept
{
    JoinItem items[64];
    const int n = join_items(items, 64);
    out[0] = 0;
    if (sel_ >= 0 && sel_ < n)
        join_key(items[sel_], out, cap);
}

void App::choose_card(const rooms::Card &k, bool watch) noexcept
{
    // A seat or watching (13.0.8): what the person picked, when the room has it; with the seats
    // full, ✕ watches by itself while a place to watch is free.
    const rooms::Doors dr = rooms::doors(k);
    if (rooms::compatible(k) && (watch ? !dr.watch : dr.first == rooms::Door::none))
    {
        const S why = !watch ? S::rooms_is_full : rooms::takes_viewers(k) ? S::vw_places_full : S::vw_why_none;
        std::snprintf(note_, sizeof note_, "%s", tr(why));
        note_until_ = net::now_us() + 4000000;
        platform::blip(platform::Blip::bad);
        return;
    }
    watch = rooms::door_for(dr, watch) == rooms::Door::watch;
    if (!rooms::compatible(k))
    {
        if (k.proto > rooms::kProto)
            std::snprintf(note_, sizeof note_, tr(S::rooms_update), k.ver[0] ? k.ver : "13.0.0");
        else
            std::snprintf(note_, sizeof note_, "%s", tr(k.cap_ps5app ? S::why_old : S::rooms_no_ps5));
        note_until_ = net::now_us() + 6000000;
        platform::blip(platform::Blip::bad);
        return;
    }
    // Anything from Rooms needs the notice once (a public room, a friend's room).
    if (k.group == rooms::Group::pub || k.group == rooms::Group::friends)
    {
        pending_card_ = k;
        pending_watch_ = watch;
        if (!need_notice(static_cast<int>(k.group == rooms::Group::pub ? notice::Need::public_room
                                                                        : notice::Need::rooms_list),
                         Pending::join_card))
            return;
    }
    // The phone handed over this room (its code, or its link) with its password: tried once
    // without the keyboard (a wrong one is refused and ✕ types it again, as for any card). Used
    // once, and only for that room.
    if (handed_pw_[0])
    {
        char pw[sizeof handed_pw_];
        std::memcpy(pw, handed_pw_, sizeof pw);
        std::memset(handed_pw_, 0, sizeof handed_pw_);
        const bool for_it = handed_pw_room_[0] && !std::strcmp(k.room, handed_pw_room_);
        handed_pw_room_[0] = 0;
        if (k.pw && for_it)
        {
            join_card(k, pw, watch);
            std::memset(pw, 0, sizeof pw);
            return;
        }
        std::memset(pw, 0, sizeof pw);
    }
    if (k.pw && k.group != rooms::Group::shared)
    {
        pending_card_ = k;
        pending_watch_ = watch;
        char t[160];
        std::snprintf(t, sizeof t, tr(S::kb_title_pw), k.name[0] ? k.name : k.host);
        open_keyboard(Kb::password, t, "", 64, true);
        return;
    }
    join_card(k, "", watch);
}

void App::join_card(const rooms::Card &k, const char *password, bool watch) noexcept
{
    platform::blip(platform::Blip::choose);
    join_card_ = k;
    join_from_card_ = true;
    // Asking to watch goes only to an engine that said it has viewers (the card's or the
    // preview's word): an older one would read the ask as a player's.
    watch = watch && rooms::takes_viewers(k) && k.group != rooms::Group::shared;
    join_watch_ = watch;
    if (k.group == rooms::Group::shared)
    {
        has_invite_ = false;
        join_invite(invite_);
        return;
    }
    JoinExtras x = default_extras();
    if (k.hub[0])
        std::snprintf(x.hub, sizeof x.hub, "%s", k.hub); // a handed room on another hub (#1166)
    x.viewer = watch;
    std::snprintf(x.device, sizeof x.device, "%s", device_);
    // only what was typed for this card (done_keyboard): the keyboard's last text may be an
    // earlier room's password, and it would be sealed to this room's key
    std::snprintf(x.password, sizeof x.password, "%s", password ? password : "");
    std::snprintf(x.pk, sizeof x.pk, "%s", k.pk);
    // a room found by its code: the code goes sealed in the knock (docs/ROOM_CODES.md)
    if (code_room_[0] && k.room[0] && !std::strcmp(k.room, code_room_))
        std::snprintf(x.room_code, sizeof x.room_code, "%s", code_for_room_);
    for_host_ = false;
    if (k.group == rooms::Group::nearby)
    {
        std::snprintf(x.via, sizeof x.via, "%s", "nearby");
        std::snprintf(addr_, sizeof addr_, "%s", k.addr);
        port_ = k.port;
        std::snprintf(engine_name_, sizeof engine_name_, "%s", k.host);
        join_id_[0] = 0;
        target_ = JoinTarget{};
        std::snprintf(target_.addr, sizeof target_.addr, "%s", k.addr);
        target_.port = k.port;
        std::snprintf(target_.name, sizeof target_.name, "%s", k.host);
        start_join_how("", x);
        return;
    }
    // A room on the hub (public, or a friend's): this app knocks on its lobby and plays it over
    // the internet itself (app/guest_rtc.cpp); this home's PS5Upload, when there is one, is the
    // fallback for a network the app's own way can't cross (docs/ROUTES.md).
    char own[64] = {};
    std::uint16_t own_port = 0;
    const bool can_bridge = own_ps5upload(own, sizeof own, &own_port);
    std::snprintf(x.via, sizeof x.via, "%s", k.group == rooms::Group::friends ? "friends" : "rooms");
    route::Candidate ways[2];
    int n_ways = 0;
    // This app's own way (the knock, then peer to peer); a build without WebRTC (the PS4's)
    // knocks only, and plays over a way the host's "ok" names that it reaches directly. Either
    // way the "ok"'s home network and Tailscale addresses are tried first.
    if (route_rtc(k.room, "", true, ways[n_ways]) || route_knock(k.room, ways[n_ways]))
        ++n_ways;
    if (can_bridge)
    {
        route::Candidate &way = ways[n_ways++];
        way = route::Candidate{};
        way.kind = route::Kind::internet;
        way.way = route::Way::bridge;
        way.lobby = true;
        std::snprintf(way.addr, sizeof way.addr, "%s", own);
        way.port = own_port;
        std::snprintf(way.room, sizeof way.room, "%s", k.room);
    }
    if (!n_ways)
    {
        // no way at all from here: said plainly, never a join to an empty address
        std::snprintf(note_, sizeof note_, "%s", tr(S::fail_no_way));
        note_until_ = net::now_us() + 6000000;
        platform::blip(platform::Blip::bad);
        return;
    }
    std::snprintf(addr_, sizeof addr_, "%s", can_bridge ? own : "");
    port_ = can_bridge ? own_port : 0;
    std::snprintf(engine_name_, sizeof engine_name_, "%s", k.host);
    join_id_[0] = 0;
    target_ = JoinTarget{};
    std::snprintf(target_.name, sizeof target_.name, "%s", k.host);
    x.remember = true;
    log("app: a room over the internet, from this PS5%s", can_bridge ? " (this home's PS5Upload as the fallback)" : "");
    start_join_how("", x, ways, n_ways);
}

void App::input_rooms(std::uint32_t p) noexcept
{
    JoinItem items[64];
    const int n = join_items(items, 64);
    if (p & pad::kCircle)
    {
        rooms_net_->clear_details();
        return back();
    }
    // L2/R2: Public, Private
    if (p & (pad::kL2 | pad::kR2))
    {
        switch_rooms_tab((p & pad::kL2) ? rooms::Tab::pub : rooms::Tab::priv);
        return;
    }
    const bool priv = rooms_tab_ == rooms::Tab::priv;
    // L1/R1: the next sort, applied here to the list this PS5 has (the hub is asked again only
    // on a refresh or a filter it applies). The Private tab has no sorts.
    if ((p & (pad::kL1 | pad::kR1)) && !priv)
    {
        const int c = static_cast<int>(rooms::Sort::count_);
        sort_ = static_cast<rooms::Sort>((static_cast<int>(sort_) + ((p & pad::kL1) ? c - 1 : 1)) % c);
        std::snprintf(settings_.sort, sizeof settings_.sort, "%s", rooms::sort_param(sort_));
        save();
        platform::blip(platform::Blip::move);
        return;
    }
    if ((p & pad::kTriangle) && !priv)
    {
        // Where the cursor is (and whether Watch is picked there), to come back to it.
        filter_from_ = stay::Kept{};
        stay::mark_row(filter_from_, static_cast<int>(Screen::rooms), sel_, n,
                       [&](int i, char *out, std::size_t cap) { join_key(items[i], out, cap); });
        filter_from_watch_ = pick_watch_ && filter_from_.key[0] && !std::strcmp(pick_key_, filter_from_.key);
        platform::blip(platform::Blip::choose);
        go(Screen::filter);
        return;
    }
    // The cursor stays on its room while the list changes under it: more rooms loaded, a
    // friend's room opening above, a room that closed. ("More rooms" pressed twice must not ask
    // to join the room that lands where the row was.)
    const auto key_of = [&](int i, char *out, std::size_t cap) { join_key(items[i], out, cap); };
    bool lost = false;
    join_restore(items, n);
    sel_ = stay::keep_row(kept_, static_cast<int>(Screen::rooms), sel_, n, key_of, &lost);
    // ↑ ↓ through the list; the bar (Enter a code, Type an address) is above its first row and
    // below its last; ← → between the bar's two buttons.
    const bool on_bar = sel_ < kJoinBar;
    if (p & (kUp | kDown))
    {
        join_restoring_ = false; // the person moved: their place is where they go now
        if (p & kUp)
            sel_ = on_bar ? (n > kJoinBar ? n - 1 : sel_) : sel_ == kJoinBar ? join_bar_ : sel_ - 1;
        else
            sel_ = on_bar ? (n > kJoinBar ? kJoinBar : sel_) : sel_ >= n - 1 ? join_bar_ : sel_ + 1;
        platform::blip(platform::Blip::move);
    }
    else if (on_bar && (p & (kLeftB | kRight)))
    {
        join_restoring_ = false;
        sel_ = (p & kLeftB) ? 0 : 1;
        platform::blip(platform::Blip::move);
    }
    sel_ = clampi(sel_, 0, n - 1);
    if (sel_ < kJoinBar)
        join_bar_ = sel_;
    stay::mark_row(kept_, static_cast<int>(Screen::rooms), sel_, n, key_of);
    if (!join_restoring_)
        join_left_ = kept_; // where to come back to after leaving the list
    if (lost)
        kept_lost_us_ = net::now_us();
    lost = stay::too_soon(kept_lost_us_, net::now_us());
    const JoinItem &it = items[sel_];
    if (on_bar && (p & (kLeftB | kRight)))
        return;
    // Join or Watch on this card (← →), where the room has both: the choice is this card's only.
    {
        char key[sizeof pick_key_];
        join_key(it, key, sizeof key);
        if (std::strcmp(key, pick_key_) != 0)
        {
            std::snprintf(pick_key_, sizeof pick_key_, "%s", key);
            pick_watch_ = false;
        }
    }
    if (lost && (p & (pad::kCross | pad::kSquare | kLeftB | kRight)))
    {
        // the row ✕ or □ was pressed for went a moment ago: not done to the room now under it
        platform::blip(platform::Blip::bad);
        return;
    }
    if ((p & (kLeftB | kRight)) && it.kind == JoinItem::card)
    {
        const rooms::Doors dr = rooms::doors(it.c);
        if (dr.join && dr.watch)
        {
            pick_watch_ = (p & kRight) != 0;
            platform::blip(platform::Blip::move);
        }
        return;
    }
    if ((p & pad::kSquare) && it.kind == JoinItem::card && it.c.group != rooms::Group::shared)
    {
        pending_card_ = it.c;
        if (it.c.group == rooms::Group::pub && !need_notice(static_cast<int>(notice::Need::rooms_list), Pending::details))
            return;
        rooms_net_->details(it.c);
        platform::blip(platform::Blip::choose);
        go(Screen::details);
        return;
    }
    if (!(p & pad::kCross))
        return;
    switch (it.kind)
    {
    case JoinItem::card: choose_card(it.c, pick_watch_); break;
    case JoinItem::locked:
        // a private room: nothing here lets anyone in (the card has no room to ask). The focused
        // card already says why on its own last line, so no toast over the list.
        platform::blip(platform::Blip::bad);
        break;
    case JoinItem::retry:
        platform::blip(platform::Blip::choose);
        rooms_net_->refresh(rooms_tab_, sort_, filter_);
        break;
    case JoinItem::more:
        platform::blip(platform::Blip::choose);
        rooms_net_->more();
        break;
    case JoinItem::code:
        // Straight to the code keyboard: the hub finds the room from any network, and only a code
        // it doesn't know asks which computer (docs/ROOM_CODES.md).
        platform::blip(platform::Blip::choose);
        for_host_ = false;
        code_[0] = 0;
        code_watch_ = false;
        code_hub_ = true;
        finding_ = 0;
        go(Screen::code);
        break;
    case JoinItem::address:
        platform::blip(platform::Blip::choose);
        for_host_ = false;
        typed_[0] = 0;
        go(Screen::address);
        break;
    }
}

void App::draw_card(Canvas &c, int x, int y, int w, int h, bool sel, const rooms::Card &k) noexcept
{
    // What ✕ does here: a seat, or watching (the person's pick on this card, or by itself when
    // the seats are full and a place to watch is free).
    const rooms::Doors dr = rooms::doors(k);
    bool picked = false;
    if (sel && pick_watch_)
    {
        char key[sizeof pick_key_];
        std::snprintf(key, sizeof key, "card|");
        card_key(k, key + 5, sizeof key - 5);
        picked = !std::strcmp(key, pick_key_);
    }
    const rooms::Door door = rooms::door_for(dr, picked);
    const bool dim = door == rooms::Door::none;
    c.round_rect(x, y, w, h, 18, sel ? col::panel_hi : col::panel, sel ? 245 : 205);
    if (sel)
        c.round_frame(x, y, w, h, 18, 3, col::accent);
    const std::uint32_t tc = dim ? col::muted : col::text;
    char line1[200], line2[320], ms[48];
    line1[0] = line2[0] = 0;
    const char *tile = k.game_title;
    // As the website's cards: [game] Room name · Host TAG / Game · 2/4 players · 0/2 watching ·
    // language · region · Needs a password / the round trip · how this PS5 gets there · the
    // host's connection. What ✕ does on the right.
    switch (k.group)
    {
    case rooms::Group::nearby:
        std::snprintf(line1, sizeof line1, tr(S::home_nearby), k.host);
        std::snprintf(line2, sizeof line2, "%s", tr(S::home_nearby_sub));
        tile = k.host;
        break;
    case rooms::Group::shared:
        std::snprintf(line1, sizeof line1, tr(S::card_from), k.from);
        std::snprintf(line2, sizeof line2, "%s", tr(S::home_invite_sub));
        tile = k.from;
        break;
    default:
    {
        std::snprintf(line1, sizeof line1, "%s · %s%s%s", k.name[0] ? k.name : k.host, k.host, k.tag[0] ? " " : "", k.tag);
        char f[96];
        add_fact(line2, sizeof line2, k.game_title);
        if (k.max > 0)
        {
            // "2/4 players" beside "0/2 watching" (only a room that takes viewers says anything
            // about them); the bare "2/4" for one that takes none, as the website shows it
            if (rooms::takes_viewers(k))
                std::snprintf(f, sizeof f, tr(S::card_players), k.in, k.max);
            else
                std::snprintf(f, sizeof f, "%d/%d", k.in, k.max);
            add_fact(line2, sizeof line2, f);
        }
        if (rooms::takes_viewers(k))
        {
            std::snprintf(f, sizeof f, tr(S::vw_card_count), k.v_in, k.v_max);
            add_fact(line2, sizeof line2, f);
        }
        if (k.lang[0])
        {
            const int li = ui::i18n::find(k.lang);
            add_fact(line2, sizeof line2, li >= 0 ? ui::i18n::name(li) : k.lang);
        }
        add_fact(line2, sizeof line2, region_text(k.region));
        if (k.pw)
            add_fact(line2, sizeof line2, tr(S::card_pw));
        break;
    }
    }
    // right side: the round trip (bars + words) and what ✕ does
    bool measured = false;
    const int e = rooms::expected_ms(k, &measured);
    const char *join_word = tr(k.group == rooms::Group::friends || k.group == rooms::Group::shared ? S::card_join : S::card_ask);
    const char *act = !rooms::compatible(k) ? tr(k.proto > rooms::kProto ? S::card_update : S::card_no_ps5)
                      : door == rooms::Door::watch ? tr(S::vw_watch)
                      : door == rooms::Door::join ? join_word
                                                  : tr(S::card_full);
    // not under the cursor: both ways in are named ("Ask to join · Watch")
    char both[160];
    if (!sel && dr.join && dr.watch)
    {
        std::snprintf(both, sizeof both, "%s · %s", join_word, tr(S::vw_watch));
        act = both;
    }
    ms[0] = 0;
    if (measured)
        std::snprintf(ms, sizeof ms, tr(S::card_measured), e);
    else if (k.history_ms >= 0)
        std::snprintf(ms, sizeof ms, tr(S::card_last), k.history_ms);
    else if (e >= 0)
        std::snprintf(ms, sizeof ms, tr(S::card_about_ms), e);
    const int ts = h - 36;
    draw_tile(c, x + 18, y + 18, ts, tile, k.game_id, false, dim);
    const int tx = x + 18 + ts + 24;
    const int rw = 300;
    const int rx = x + w - rw;
    // the room and host beside what ✕ does (top right); the facts and the way there below, the
    // whole width
    c.text(Font::body, tx, y + 16, line1, tc, rx - tx - 24);
    c.text(Font::small, tx, y + 22 + ui::font_height(Font::body), line2, col::muted, x + w - 32 - tx);
    // the third line: the round trip, how this PS5 gets there, the host's network
    {
        int lx = tx;
        const int ly = y + h - 18 - 30, end = x + w - 32;
        const auto piece = [&](const char *s, std::uint32_t colour) {
            if (!s || !*s || lx >= end)
                return;
            if (lx > tx)
                lx += c.text(Font::small, lx, ly + 4, " · ", col::muted, end - lx);
            if (lx < end)
                lx += c.text(Font::small, lx, ly + 4, s, colour, end - lx);
        };
        if (e >= 0)
        {
            lx += draw_bars(c, lx, ly, rooms::bars_for_ms(e), !measured) + 14;
            lx += c.text(Font::small, lx, ly + 4, ms, col::muted, end - lx);
        }
        char reach[120];
        std::uint32_t reach_col = col::muted;
        if (reach_text(rooms::reach_of(k), reach, sizeof reach, &reach_col))
            piece(reach, reach_col);
        if (k.net)
        {
            char net[120];
            const S word = k.net == 'o' ? S::net_open : k.net == 'm' ? S::net_moderate : S::net_strict;
            std::snprintf(net, sizeof net, tr(S::net_host), tr(word));
            piece(net, k.net == 'o' ? col::good : k.net == 'm' ? col::warn : col::bad);
        }
#ifdef PLAY_PS4
        // a PS4 shows H.264 only: the host switches with one click once you ask (the room stays open)
        if (!std::strcmp(k.codec, "hevc"))
            piece(tr(S::card_needs_h264), col::warn);
#endif
    }
    if (sel)
    {
        const int bw = c.button(Canvas::Glyph::cross, rx, y + 18, 40);
        c.text(Font::body, rx + bw + 12, y + 18 + 20 - ui::font_height(Font::body) / 2, act, dim ? col::muted : col::text,
               rw - bw - 24);
    }
    else
        c.text(Font::small, rx, y + 24, act, col::muted, rw - 24);
}

void App::draw_locked(Canvas &c, int x, int y, int w, int h, bool sel, const rooms::Locked &l) noexcept
{
    // Greyed, with a lock and no way in: the game (when the hub knows it), the players, how long
    // it has been open. Nothing names the host.
    c.round_rect(x, y, w, h, 18, sel ? col::panel_hi : col::panel, sel ? 200 : 120);
    if (sel)
        c.round_frame(x, y, w, h, 18, 3, col::accent_dim);
    const int ts = h - 36;
    draw_tile(c, x + 18, y + 18, ts, nullptr, nullptr, true, true);
    const int tx = x + 18 + ts + 24;
    c.text(Font::body, tx, y + 16, l.game_title[0] ? l.game_title : tr(S::card_private), col::muted, w - (tx - x) - 32);
    char line2[240] = {}, f[96];
    if (l.game_title[0])
        add_fact(line2, sizeof line2, tr(S::card_private));
    if (l.max > 0)
    {
        std::snprintf(f, sizeof f, tr(S::card_players), l.in, l.max);
        add_fact(line2, sizeof line2, f);
    }
    open_for(l.age_s, f, sizeof f);
    add_fact(line2, sizeof line2, f);
    c.text(Font::small, tx, y + 22 + ui::font_height(Font::body), line2, col::muted, w - (tx - x) - 32);
    if (sel)
        c.text(Font::small, tx, y + h - 18 - 26, tr(S::card_private_why), col::muted, w - (tx - x) - 32);
}

void App::draw_rooms(Canvas &c) noexcept
{
    char t[160];
    const bool priv = rooms_tab_ == rooms::Tab::priv;
    draw_frame(c, tr(S::rooms_title));
    // The tabs beside the title: L2 [Public] [Private] R2, the one on show lit and underlined.
    {
        int x = kLeft + Canvas::text_width(Font::title, tr(S::rooms_title)) + 60;
        x += c.button(Canvas::Glyph::l2, x, kTop + 6, 40) + 10;
        for (int i = 0; i < 2; ++i)
        {
            const bool on = (i == 1) == priv;
            const char *label = tr(i ? S::tab_private : S::tab_public);
            const int pw = Canvas::text_width(Font::body, label) + 48;
            if (on)
            {
                c.round_rect(x, kTop, pw, 52, 26, col::panel_hi, 255);
                c.fill(x + 20, kTop + 46, pw - 40, 4, col::accent);
            }
            c.text(Font::body, x + 24, kTop + 26 - ui::font_height(Font::body) / 2, label, on ? col::text : col::muted);
            x += pw + 8;
        }
        c.button(Canvas::Glyph::r2, x + 2, kTop + 6, 40);
    }
    // △ Filter, top right, with "Filters on (N)" lit while any is on (Public only: Private has none)
    if (!priv)
    {
        const int fx = 1340;
        const int bw = c.button(Canvas::Glyph::triangle, fx, kTop + 6, 40);
        filter_label(filter_, t, sizeof t);
        c.text(Font::body, fx + bw + 12, kTop + 10, t, filter_.any() ? col::accent : col::muted, 1840 - fx - bw - 12);
    }
    JoinItem items[64];
    const int n = join_items(items, 64);
    {
        const auto key_of = [&](int i, char *out, std::size_t cap) { join_key(items[i], out, cap); };
        join_restore(items, n);
        bool lost = false;
        sel_ = stay::keep_row(kept_, static_cast<int>(Screen::rooms), sel_, n, key_of, &lost);
        stay::mark_row(kept_, static_cast<int>(Screen::rooms), sel_, n, key_of);
        if (!join_restoring_)
            join_left_ = kept_;
        if (lost)
            kept_lost_us_ = net::now_us();
    }
    const int w = 1160, ch = 150, lh = 96;
    // The bar: the two ways in by hand, small, above the list. Beside it: the sort (Public, L1/R1),
    // or why a private room needs its code (Private: "Enter a code" is right there).
    {
        int bx = kLeft;
        const int by = 178, bh = 64;
        for (int i = 0; i < kJoinBar; ++i)
        {
            const char *label = tr(items[i].kind == JoinItem::code ? S::rooms_code : S::rooms_address);
            const int pw = Canvas::text_width(Font::body, label) + 64;
            const bool s = sel_ == i;
            c.round_rect(bx, by, pw, bh, bh / 2, s ? col::accent : col::panel, s ? 255 : 220);
            c.text(Font::body, bx + 32, by + (bh - ui::font_height(Font::body)) / 2, label, s ? col::on_accent : col::text);
            bx += pw + 16;
        }
        bx += 24;
        if (priv)
            c.text_wrap(Font::small, bx, by + 2, 1840 - bx, tr(S::priv_note), col::muted, 2);
        else
        {
            std::snprintf(t, sizeof t, tr(S::rooms_sort), tr(sort_label(sort_)));
            bx += c.button(Canvas::Glyph::l1, bx, by + 12, 40) + 10;
            // (the row is free to the right edge: Details start below it)
            bx += c.text(Font::body, bx, by + (bh - ui::font_height(Font::body)) / 2, t, col::muted, 1840 - 60 - bx) + 10;
            c.button(Canvas::Glyph::r1, bx, by + 12, 40);
        }
    }
    // The list below it: section headers when the group changes, the public rooms' state (loading,
    // none, no match) where they would be, then the locked cards. Laid out first, so the row under
    // the cursor can be kept in view.
    struct Entry
    {
        enum Kind : std::uint8_t
        {
            header,
            message,
            item,
        } kind;
        int i;   // item index, or the header's group
        int h;   // height with the gap after it
        const char *text;
    };
    Entry ent[96];
    int ne = 0;
    char count_line[200] = {};
    if (priv)
    {
        // The Private tab: its heading, how many private games are on and how many play them,
        // then the locked cards; "No private games right now." when there are none.
        const RoomsNet::View &v = rv_;
        const bool mine = rooms_list_is_tab();
        ent[ne++] = Entry{Entry::header, -1, 40, nullptr};
        if (v.state == RoomsNet::State::loading || v.state == RoomsNet::State::idle || !mine)
        {
            if (v.state != RoomsNet::State::unreachable)
                ent[ne++] = Entry{Entry::message, 0, 90, tr(S::rooms_loading)};
        }
        else if (v.state == RoomsNet::State::off)
            ent[ne++] = Entry{Entry::message, 0, 90, tr(S::rooms_off)};
        else if (v.state == RoomsNet::State::ok)
        {
            int nr = 0, np = 0;
            rooms::private_counts(v.list, &nr, &np);
            bool any = false;
            for (int i = kJoinBar; i < n; ++i)
                any = any || items[i].kind == JoinItem::locked;
            if (!any && !nr)
                ent[ne++] = Entry{Entry::message, 0, 90, tr(S::priv_none)};
            else
            {
                rooms::private_count_line(count_line, sizeof count_line, nr, np, tr(S::priv_games_one), tr(S::priv_games),
                                          tr(S::priv_players_one), tr(S::priv_players));
                ent[ne++] = Entry{Entry::message, 0, 56, count_line};
            }
        }
        for (int i = kJoinBar; i < n && ne < 90; ++i)
            ent[ne++] = Entry{Entry::item, i, (items[i].kind == JoinItem::locked ? ch : lh) + 14, nullptr};
    }
    else
    {
        const RoomsNet::View &v = rv_;
        bool any_public = false;
        for (int i = kJoinBar; i < n; ++i)
            any_public = any_public || (items[i].kind == JoinItem::card && items[i].c.group == rooms::Group::pub);
        const char *msg = nullptr;
        if (v.state == RoomsNet::State::loading || v.state == RoomsNet::State::idle || !rooms_list_is_tab())
            msg = tr(S::rooms_loading);
        else if (v.state == RoomsNet::State::off)
            msg = tr(S::rooms_off);
        else if (v.state == RoomsNet::State::ok && !any_public)
            // the filters hide rooms (on this PS5 or at the hub): say so, and how to change them
            msg = filter_.any() ? tr(S::pub_nomatch) : tr(S::pub_none);
        int last_group = -1;
        bool public_started = false;
        const auto start_public = [&]() {
            if (public_started)
                return;
            public_started = true;
            if (last_group != static_cast<int>(rooms::Group::pub))
                ent[ne++] = Entry{Entry::header, static_cast<int>(rooms::Group::pub), 40, nullptr};
            last_group = static_cast<int>(rooms::Group::pub);
            if (msg && v.state != RoomsNet::State::unreachable)
                ent[ne++] = Entry{Entry::message, 0, 90, msg};
        };
        for (int i = kJoinBar; i < n && ne < 90; ++i)
        {
            const JoinItem &it = items[i];
            if (it.kind == JoinItem::card && it.c.group != rooms::Group::pub)
            {
                if (static_cast<int>(it.c.group) != last_group)
                    ent[ne++] = Entry{Entry::header, static_cast<int>(it.c.group), 40, nullptr};
                last_group = static_cast<int>(it.c.group);
                ent[ne++] = Entry{Entry::item, i, ch + 14, nullptr};
                continue;
            }
            if (it.kind == JoinItem::card)
            {
                // the first public card: its header (no message: there are rooms)
                if (!public_started)
                {
                    public_started = true;
                    ent[ne++] = Entry{Entry::header, static_cast<int>(rooms::Group::pub), 40, nullptr};
                    last_group = static_cast<int>(rooms::Group::pub);
                }
                ent[ne++] = Entry{Entry::item, i, ch + 14, nullptr};
                continue;
            }
            start_public();
            ent[ne++] = Entry{Entry::item, i, (it.kind == JoinItem::locked ? ch : lh) + 14, nullptr};
        }
        start_public();
    }
    // keep the row under the cursor in view (the bar is always in view)
    const int top = 268, bottom = 975;
    int first = 0;
    if (sel_ >= kJoinBar)
    {
        int at = 0;
        while (at < ne && !(ent[at].kind == Entry::item && ent[at].i == sel_))
            ++at;
        int hgt = 0;
        for (int k = at; k >= 0; --k)
        {
            hgt += ent[k].h;
            if (hgt > bottom - top)
            {
                first = k + 1;
                break;
            }
        }
    }
    int y = top;
    for (int k = first; k < ne; ++k)
    {
        const Entry &e = ent[k];
        if (y + e.h - 14 > bottom)
            break;
        switch (e.kind)
        {
        case Entry::header:
        {
            // The list's own heading (Public or Private: the hub's) carries the rooms server's
            // status on its right, from the answers the list itself got.
            int sw = 0;
            if (e.i < 0 || e.i == static_cast<int>(rooms::Group::pub))
            {
                char line[120];
                if (rooms::server_line(line, sizeof line, rv_.server, rv_.server_ms, tr(S::srv_checking), tr(S::srv_online),
                                       tr(S::srv_online_ms), tr(S::srv_unreachable), tr(S::srv_update)))
                {
                    const bool bad = rv_.server == rooms::Server::unreachable || rv_.server == rooms::Server::update;
                    sw = Canvas::text_width(Font::small, line);
                    if (sw > w / 2)
                        sw = w / 2;
                    c.text(Font::small, kLeft + w - 6 - sw, y + 4, line, bad ? col::warn : col::muted, sw);
                }
            }
            c.text(Font::small, kLeft + 6, y + 4, e.i < 0 ? tr(S::grp_private) : tr(group_label(static_cast<rooms::Group>(e.i))),
                   col::muted, w - 12 - (sw ? sw + 24 : 0));
            break;
        }
        case Entry::message: c.text_wrap(Font::small, kLeft + 6, y, w - 12, e.text, col::muted); break;
        case Entry::item:
        {
            const JoinItem &it = items[e.i];
            if (it.kind == JoinItem::card)
                draw_card(c, kLeft, y, w, ch, sel_ == e.i, it.c);
            else if (it.kind == JoinItem::locked)
                draw_locked(c, kLeft, y, w, ch, sel_ == e.i, it.l);
            else
                draw_row(c, kLeft, y, w, lh, sel_ == e.i,
                         tr(it.kind != JoinItem::retry          ? S::rooms_more
                            : rv_.server == rooms::Server::update ? S::srv_update
                                                                   : S::rooms_unreachable),
                         nullptr);
            break;
        }
        }
        y += e.h;
    }
    // right: the focused card's details strip (after 1 s focused)
    const JoinItem &cur = items[sel_];
    if (cur.kind == JoinItem::card && cur.c.group != rooms::Group::shared)
    {
        char key[72];
        card_key(cur.c, key, sizeof key);
        if (std::strcmp(key, focus_key_) != 0)
        {
            std::snprintf(focus_key_, sizeof focus_key_, "%s", key);
            focus_since_ = net::now_us();
        }
        else if (focus_since_ && net::now_us() - focus_since_ > kFocusUs && !fake_.on && rooms_net_)
        {
            // Details for a public card only once the notice is accepted (it is "from Rooms").
            if (cur.c.group != rooms::Group::pub || settings_.notice >= notice::kVersion)
                rooms_net_->details(cur.c);
            focus_since_ = 0;
        }
        if (!std::strcmp(rv_.detail_key, cur.c.room[0] ? cur.c.room : "") || fake_.on ||
            (cur.c.addr[0] && rv_.detail != RoomsNet::Detail::none))
            draw_details_panel(c, 1340, 268, 500, cur.c, false);
    }
    else
        focus_key_[0] = 0;
    // bottom right: how rooms over the internet are played from this PS5
    {
        char what[120], chip[160];
        std::uint32_t colour = col::muted;
        if (reach_text(rooms::internet_reach(), what, sizeof what, &colour))
        {
            std::snprintf(chip, sizeof chip, tr(S::reach_footer), what);
            const int cw = Canvas::text_width(Font::small, chip) + 36;
            const int cwm = cw > 680 ? 680 : cw;
            const int cx = 1840 - cwm;
            c.round_rect(cx, 988, cwm, 48, 24, col::panel, 230);
            c.text(Font::small, cx + 18, 988 + (48 - ui::font_height(Font::small)) / 2, chip, colour, cwm - 36);
        }
    }
    // ← → on a room with both ways in: the other one (✕ does the one on the card)
    const rooms::Doors cur_doors = cur.kind == JoinItem::card ? rooms::doors(cur.c) : rooms::Doors{};
    if (cur_doors.join && cur_doors.watch)
    {
        char key[sizeof pick_key_];
        join_key(cur, key, sizeof key);
        const bool watching = pick_watch_ && !std::strcmp(key, pick_key_);
        const int g[] = {G_CROSS, static_cast<int>(Canvas::Glyph::dpad), G_SQUARE, G_TRIANGLE, G_CIRCLE};
        const S l[] = {S::hint_choose, watching ? S::card_join : S::vw_watch, S::hint_details, S::hint_filter, S::hint_back};
        draw_hints(c, g, l, 5);
        return;
    }
    if (cur.kind == JoinItem::locked)
    {
        // a private room: nothing to choose or open (and no filters on this tab)
        const int g2[] = {G_CIRCLE};
        const S l2[] = {S::hint_back};
        draw_hints(c, g2, l2, 1);
        return;
    }
    if (priv)
    {
        const int g3[] = {G_CROSS, G_CIRCLE};
        const S l3[] = {S::hint_choose, S::hint_back};
        draw_hints(c, g3, l3, 2);
        return;
    }
    if (cur.kind != JoinItem::card)
    {
        const int g3[] = {G_CROSS, G_TRIANGLE, G_CIRCLE};
        const S l3[] = {S::hint_choose, S::hint_filter, S::hint_back};
        draw_hints(c, g3, l3, 3);
        return;
    }
    const int g[] = {G_CROSS, G_SQUARE, G_TRIANGLE, G_CIRCLE};
    const S l[] = {S::hint_choose, S::hint_details, S::hint_filter, S::hint_back};
    draw_hints(c, g, l, 4);
}

// ---- Details ----------------------------------------------------------------------------------
void App::draw_details_panel(Canvas &c, int x, int y, int w, const rooms::Card &k, bool full) noexcept
{
    const RoomsNet::View &v = rv_;
    char b[320];
    const rooms::Preview &p = v.preview;
    const char *host = p.host[0] ? p.host : k.host;
    if (full)
    {
        c.text(Font::title, x, y, p.room_name[0] ? p.room_name : k.name[0] ? k.name : host, col::text, w);
        y += 64;
    }
    if (v.detail == RoomsNet::Detail::loading)
    {
        c.text(Font::small, x, y, tr(S::det_loading), col::muted, w);
        return;
    }
    if (v.detail != RoomsNet::Detail::ok)
    {
        const S why = v.detail == RoomsNet::Detail::old_host    ? S::det_old
                      : v.detail == RoomsNet::Detail::no_direct ? S::det_no_direct
                      : v.detail == RoomsNet::Detail::no_answer ? S::det_no_answer
                      : v.detail == RoomsNet::Detail::gone      ? S::det_gone
                                                                : S::det_loading;
        if (v.detail != RoomsNet::Detail::none)
            y += c.text_wrap(Font::small, x, y, w, tr(why), col::muted) + 16;
    }
    else
    {
        std::snprintf(b, sizeof b, tr(S::det_host), host, p.tag[0] ? p.tag : k.tag);
        c.text(Font::small, x, y, b, col::text, w);
        y += 40;
        if (p.game_title[0])
        {
            c.text(Font::small, x, y, p.game_title, col::text, w);
            y += 40;
        }
        if (p.res[0])
        {
            std::snprintf(b, sizeof b, tr(S::det_stream), p.res, p.fps, !std::strcmp(p.codec, "h264") ? "H.264" : "HEVC",
                          (p.kbps + 500) / 1000);
            c.text(Font::small, x, y, b, col::muted, w);
            y += 40;
        }
        if (p.playing_min >= 0)
        {
            std::snprintf(b, sizeof b, tr(S::det_playing), p.playing_min);
            c.text(Font::small, x, y, b, col::muted, w);
            y += 40;
        }
        if (p.n_players)
        {
            c.text(Font::small, x, y, tr(S::det_players), col::muted);
            y += 38;
            for (int i = 0; i < p.n_players; ++i)
            {
                std::snprintf(b, sizeof b, tr(S::det_seat), p.players[i].seat, p.players[i].name);
                const int bars = rooms::bars_of(p.players[i].tier);
                if (bars)
                    draw_bars(c, x, y + 2, bars, false);
                c.text(Font::small, x + 66, y + 4, b, col::text, w - 70);
                y += 38;
            }
        }
        // who watches, when the room takes viewers
        if (const rooms::Card kv = card_now(k); rooms::takes_viewers(kv))
        {
            std::snprintf(b, sizeof b, tr(S::vw_det_count), kv.v_in, kv.v_max);
            c.text(Font::small, x, y, b, col::muted, w);
            y += 38;
        }
        if (p.pw)
        {
            c.text(Font::small, x, y, tr(S::det_pw), col::muted, w);
            y += 38;
        }
    }
    // your expected round trip: measured on a direct way, else the estimate
    bool measured = false;
    rooms::Card kk = k;
    if (v.measured_ms >= 0)
        kk.measured_ms = v.measured_ms;
    const int e = rooms::expected_ms(kk, &measured);
    y += 10;
    if (e < 0)
        std::snprintf(b, sizeof b, tr(S::det_you_unknown), host);
    else if (measured)
    {
        static const S tiers[] = {S::tier_down, S::tier_poor, S::tier_playable, S::tier_good, S::tier_excellent};
        std::snprintf(b, sizeof b, tr(S::det_you_measured), host, tr(tiers[rooms::bars_for_ms(e)]), e);
    }
    else
        std::snprintf(b, sizeof b, tr(S::det_you_about), host, e);
    if (e >= 0)
        draw_bars(c, x, y + 2, rooms::bars_for_ms(e), !measured);
    c.text_wrap(Font::small, x + (e >= 0 ? 66 : 0), y + 4, w - 70, b, col::text);
}

void App::input_details(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return back();
    // ✕: a seat (or watching, when the seats are full); □: watching, where the room has both
    const rooms::Card k = card_now(pending_card_);
    const rooms::Doors dr = rooms::doors(k);
    if (p & pad::kCross)
    {
        back();
        choose_card(k);
    }
    else if ((p & pad::kSquare) && dr.join && dr.watch)
    {
        back();
        choose_card(k, true);
    }
}

void App::draw_details(Canvas &c) noexcept
{
    draw_frame(c, tr(S::det_title));
    draw_details_panel(c, kLeft, 200, 1300, pending_card_, true);
    const rooms::Doors dr = rooms::doors(card_now(pending_card_));
    const int g[] = {G_CROSS, G_SQUARE, G_CIRCLE};
    if (dr.join && dr.watch)
    {
        const S l[] = {S::card_ask, S::vw_watch, S::hint_back};
        draw_hints(c, g, l, 3);
        return;
    }
    const int g2[] = {G_CROSS, G_CIRCLE};
    const S l[] = {dr.first == rooms::Door::watch ? S::vw_watch : S::card_ask, S::hint_back};
    draw_hints(c, g2, l, 2);
}

// ---- the filter sheet -------------------------------------------------------------------------
void App::input_filter(std::uint32_t p) noexcept
{
    constexpr int kRows = 8;
    if (p & (pad::kCircle | pad::kTriangle))
    {
        settings_.f_space = filter_.space, settings_.f_nopw = filter_.nopw, settings_.f_myver = filter_.myver;
        settings_.f_near = filter_.near, settings_.f_watch = filter_.watch;
        settings_.f_open = filter_.open;
        std::snprintf(settings_.f_lang, sizeof settings_.f_lang, "%s", filter_.lang);
        save();
        if (!fake_.on)
            rooms_net_->refresh(rooms_tab_, sort_, filter_);
        back(); // the row Filter opened from (settle_back: back_from_filter)
        return;
    }
    if (p & pad::kSquare)
    {
        filter_ = rooms::Filter{};
        platform::blip(platform::Blip::back);
        return;
    }
    if (p & kUp)
        sel_ = (sel_ + kRows - 1) % kRows, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % kRows, platform::blip(platform::Blip::move);
    const bool left = p & kLeftB;
    if (!(p & (pad::kCross | kLeftB | kRight)))
        return;
    platform::blip(platform::Blip::choose);
    switch (sel_)
    {
    case 0: filter_.space = !filter_.space; break;
    case 1: filter_.nopw = !filter_.nopw; break;
    case 2: filter_.myver = !filter_.myver; break;
    case 3: filter_.near = !filter_.near; break;
    case 4: filter_.watch = !filter_.watch; break;
    case 5: filter_.open = !filter_.open; break;
    case 6:
    {
        const int n = ui::i18n::count();
        int at = filter_.lang[0] ? ui::i18n::find(filter_.lang) : -1;
        at = (at + 1 + (left ? n : 1)) % (n + 1) - 1;
        std::snprintf(filter_.lang, sizeof filter_.lang, "%s", at < 0 ? "" : ui::i18n::code(at));
        break;
    }
    case 7:
        if (p & pad::kCross)
            open_keyboard(Kb::game, tr(S::kb_title_game), filter_.game, 40, false);
        else
            filter_.game[0] = 0;
        break;
    }
}

// Back on a list from a screen opened from it: the cursor goes to the row it was on, never to row
// 0 by default. Home: "Host from this PS5" after Host, not "Join a room"; when its row
// went (a game nearby that closed): the first of home's own rows, never a game. The Join list: as
// from Filter.
void App::settle_back(const stay::Kept &was) noexcept
{
    if (screen_ == Screen::home)
    {
        EasyRow easy[kEasyRows];
        const int ne = easy_rows(easy, kEasyRows);
        const int n = ne + kHomeN;
        const auto key_of = [&](int i, char *out, std::size_t cap) { home_key(easy, ne, i, out, cap); };
        bool found = false;
        // nothing kept (no press there yet): the top row, as before
        const int fallback = was.where == static_cast<int>(Screen::home) && was.key[0] ? ne : 0;
        sel_ = stay::back_to_row(was, static_cast<int>(Screen::home), n, fallback, key_of, &found);
        stay::mark_row(kept_, static_cast<int>(Screen::home), sel_, n, key_of);
    }
    else if (screen_ == Screen::rooms)
    {
        // From Filter, filter_from_ says where (and whether Watch was picked); from anywhere else
        // (Enter a code, Details), the row kept when it opened, with nothing picked.
        if (!filter_from_.key[0])
        {
            filter_from_ = was;
            filter_from_watch_ = false;
        }
        back_from_filter();
    }
}

// Back on the Join list from Filter (or another screen opened from it): the cursor goes to the
// row it was on (with its Watch pick). When the filter hid that row: the first card whose ✕ does
// not watch, with nothing picked, so a careless ✕ never watches a stranger's room (else the first
// row that is not a card).
void App::back_from_filter() noexcept
{
    if (screen_ != Screen::rooms)
        return;
    JoinItem items[64];
    const int n = join_items(items, 64);
    const auto key_of = [&](int i, char *out, std::size_t cap) { join_key(items[i], out, cap); };
    int fallback = -1, first_row = -1;
    for (int i = 0; i < n && fallback < 0; ++i)
    {
        if (items[i].kind != JoinItem::card)
            first_row = first_row < 0 ? i : first_row;
        else if (rooms::doors(items[i].c).first != rooms::Door::watch)
            fallback = i;
    }
    bool found = false;
    sel_ = stay::back_to_row(filter_from_, static_cast<int>(Screen::rooms), n, fallback >= 0 ? fallback : first_row,
                             key_of, &found);
    kept_ = stay::Kept{};
    stay::mark_row(kept_, static_cast<int>(Screen::rooms), sel_, n, key_of);
    char key[sizeof pick_key_] = {};
    if (n > 0)
        join_key(items[sel_], key, sizeof key);
    std::snprintf(pick_key_, sizeof pick_key_, "%s", key);
    pick_watch_ = found && filter_from_watch_;
    filter_from_ = stay::Kept{};
    filter_from_watch_ = false;
}

void App::draw_filter(Canvas &c) noexcept
{
    {
        char t[160];
        filter_label(filter_, t, sizeof t);
        draw_frame(c, t);
    }
    // the website's filters, in its order (private rooms have their own tab, L2/R2 on Join)
    const S rows[] = {S::flt_space, S::flt_nopw, S::flt_myver, S::flt_close, S::flt_watch, S::flt_open};
    const bool vals[] = {filter_.space, filter_.nopw, filter_.myver, filter_.near, filter_.watch, filter_.open};
    constexpr int kStep = 84, kH = 76;
    int y = 196;
    for (int i = 0; i < 6; ++i, y += kStep)
        draw_row(c, kLeft, y, 1100, kH, sel_ == i, tr(rows[i]), nullptr, tr(vals[i] ? S::on : S::off));
    const int li = filter_.lang[0] ? ui::i18n::find(filter_.lang) : -1;
    draw_row(c, kLeft, y, 1100, kH, sel_ == 6, tr(S::flt_lang), nullptr, li >= 0 ? ui::i18n::name(li) : tr(S::flt_any));
    y += kStep;
    draw_row(c, kLeft, y, 1100, kH, sel_ == 7, tr(S::flt_game), nullptr, filter_.game[0] ? filter_.game : tr(S::flt_game_any));
    // what the focused filter does, beside the rows: "Close to you" is an estimate
    if (sel_ == 3)
        c.text_wrap(Font::small, 1300, 196 + 3 * kStep + 8, 520, tr(S::flt_close_sub), col::muted);
    const int g[] = {G_CROSS, G_SQUARE, G_CIRCLE};
    const S l[] = {S::hint_change, S::hint_clear, S::hint_back};
    draw_hints(c, g, l, 3);
}

// ---- the on-screen keyboard -------------------------------------------------------------------
void App::open_keyboard(Kb why, const char *title, const char *text, int max_chars, bool secret) noexcept
{
    kb_for_ = why;
    std::snprintf(kb_title_, sizeof kb_title_, "%s", title);
    kb_.reset(text, max_chars, secret);
    kb_typed_us_ = 0;
    go(Screen::keyboard);
}

void App::fake_keyboard(const char *title, const char *text, bool secret) noexcept
{
    std::snprintf(kb_title_, sizeof kb_title_, "%s", title);
    kb_.reset(text, 64, secret);
}

void App::input_keyboard(std::uint32_t p, std::uint32_t) noexcept
{
    if (p & pad::kCircle)
    {
        kb_.reset("", 1, false);
        pending_ = Pending::none;
        return back();
    }
    if (p & kUp)
        kb_.move(0, -1);
    if (p & kDown)
        kb_.move(0, 1);
    if (p & kLeftB)
        kb_.move(-1, 0);
    if (p & kRight)
        kb_.move(1, 0);
    if (p & (kUp | kDown | kLeftB | kRight))
        platform::blip(platform::Blip::move);
    if (p & pad::kSquare)
        kb_.del(), platform::blip(platform::Blip::back);
    if (p & pad::kTriangle)
        kb_.space(), kb_typed_us_ = net::now_us(), platform::blip(platform::Blip::choose);
    if (p & pad::kL1)
        kb_.toggle_symbols(), platform::blip(platform::Blip::move);
    if (p & pad::kR1)
        kb_.toggle_shift(), platform::blip(platform::Blip::move);
    bool done = (p & (pad::kR2 | pad::kOptions)) != 0;
    if (p & pad::kCross)
    {
        kb_typed_us_ = net::now_us();
        done = kb_.press() || done;
        platform::blip(platform::Blip::choose);
    }
    if (done)
    {
        // replace the keyboard with what comes next
        if (depth_ > 0)
            screen_ = stack_[--depth_];
        sel_ = 0;
        done_keyboard();
    }
}

void App::done_keyboard() noexcept
{
    const char *t = kb_.text();
    switch (kb_for_)
    {
    case Kb::password:
    {
        if (!*t)
            return;
        // Used once, for the room it was typed for, and gone from the keyboard after.
        char pw[260];
        std::snprintf(pw, sizeof pw, "%s", t);
        kb_.reset("", 1, true);
        const GuestView gv = guest_view();
        if (gv.phase == GuestView::password && guest_->running())
            guest_->send_password(pw); // the engine's challenge is waiting: sealed and sent now
        else
            join_card(pending_card_, pw, pending_watch_);
        std::memset(pw, 0, sizeof pw);
        return;
    }
    case Kb::name:
    {
        char clean[48];
        if (!rooms::clean_name(t, clean, sizeof clean))
            return;
        std::snprintf(join_name_, sizeof join_name_, "%s", clean);
        // the same way again with the new name
        start_join_how(code_, last_extras_, n_last_ways_ ? last_ways_ : nullptr, n_last_ways_);
        return;
    }
    case Kb::chat:
        if (*t && !guest_->send_text(t))
        {
            std::snprintf(note_, sizeof note_, "%s", tr(S::chat_slow));
            note_until_ = net::now_us() + 3000000;
        }
        return;
    case Kb::game:
        std::snprintf(filter_.game, sizeof filter_.game, "%s", t);
        return;
    case Kb::room_name:
    {
        char clean[48];
        if (!rooms::clean_name(t, clean, sizeof clean))
            return;
        char js[120];
        json::Writer w(js, sizeof js);
        w.str(clean);
        if (w.ok())
            host_->room_set("name", js);
        return;
    }
    case Kb::room_pw:
    {
        if (!rooms::password_ok(t))
        {
            std::snprintf(note_, sizeof note_, "%s", tr(S::pw_short));
            note_until_ = net::now_us() + 4000000;
            platform::blip(platform::Blip::bad);
            kb_.reset("", 1, true);
            return;
        }
        char js[300];
        json::Writer w(js, sizeof js);
        w.str(t);
        if (w.ok())
            host_->room_set("password", js);
        kb_.reset("", 1, true);
        return;
    }
    case Kb::host_pw:
    {
        // kept in the plan until Start (nothing typed: as it was)
        if (!*t)
            return;
        if (!rooms::password_ok(t))
        {
            std::snprintf(note_, sizeof note_, "%s", tr(S::pw_short));
            note_until_ = net::now_us() + 4000000;
            platform::blip(platform::Blip::bad);
            kb_.reset("", 1, true);
            return;
        }
        std::snprintf(hs_.password, sizeof hs_.password, "%s", t);
        hs_.pw = 1;
        kb_.reset("", 1, true);
        return;
    }
    case Kb::hub_name:
        // Settings › Rooms hub › Add a hub: the name (may be left empty: its address shows), then
        // its address on the same keyboard
        std::snprintf(hub_new_name_, sizeof hub_new_name_, "%s", t);
        open_keyboard(Kb::hub_addr, tr(S::kb_title_hub_addr), "https://", 100, false);
        return;
    case Kb::hub_addr:
    {
        int at = -1;
        const hubs::List::Add a = hubs_.add(hub_new_name_, t, &at);
        hub_new_name_[0] = 0;
        S said = S::hubs_added;
        if (a == hubs::List::Add::added)
        {
            save_hubs();
            platform::blip(platform::Blip::choose);
            log("hubs: added one (%d now)", hubs_.count());
        }
        else
        {
            said = a == hubs::List::Add::exists ? S::hubs_exists : a == hubs::List::Add::full ? S::hubs_full : S::hubs_bad;
            platform::blip(platform::Blip::bad);
        }
        if (at >= 0)
            sel_ = at; // on the hub: ✕ uses it
        std::snprintf(note_, sizeof note_, "%s", tr(said));
        note_until_ = net::now_us() + 5000000;
        return;
    }
    }
}

void App::draw_keyboard(Canvas &c) noexcept
{
    draw_frame(c, kb_title_);
    c.text(Font::small, kLeft, kTop + 70, tr(S::kb_help), col::muted);
    c.round_rect(kLeft, 220, 1560, 110, 16, col::panel, 230);
    c.round_frame(kLeft, 220, 1560, 110, 16, 3, col::accent);
    char shown[300];
    kb_.shown(shown, sizeof shown - 2, kb_typed_us_ && net::now_us() - kb_typed_us_ < 1000000);
    std::strncat(shown, "_", sizeof shown - std::strlen(shown) - 1);
    c.text(Font::title, kLeft + 30, 220 + (110 - ui::font_height(Font::title)) / 2, shown, col::text, 1500);
    const int kw = 144, kh = 104, kg = 14, ky = 380;
    for (int r = 0; r < textkb::kRows; ++r)
        for (int col_i = 0; col_i < textkb::kCols; ++col_i)
        {
            const char *label;
            const textkb::Special sp = kb_.key(r, col_i, &label);
            int span = 1;
            if (r == 3)
            {
                // the wide keys draw once, at their first column
                if (sp == textkb::k_space && col_i != 2)
                    continue;
                if (sp == textkb::k_delete && col_i != 7)
                    continue;
                span = sp == textkb::k_space ? 5 : sp == textkb::k_delete ? 2 : 1;
            }
            const int kx = kLeft + col_i * (kw + kg), yy = ky + r * (kh + kg);
            const int ww = span * kw + (span - 1) * kg;
            const bool sel = kb_.row() == r && (kb_.col() == col_i || (span > 1 && kb_.col() >= col_i && kb_.col() < col_i + span));
            const bool lit = (sp == textkb::k_shift && kb_.shift()) || (sp == textkb::k_symbols && kb_.symbols());
            c.round_rect(kx, yy, ww, kh, 14, sel ? col::accent : lit ? col::accent_dim : col::panel, sel ? 255 : 220);
            const char *t = label;
            if (sp == textkb::k_shift)
                t = tr(S::kb_shift);
            else if (sp == textkb::k_symbols)
                t = tr(kb_.symbols() ? S::kb_letters : S::kb_symbols);
            else if (sp == textkb::k_space)
                t = tr(S::kb_space);
            else if (sp == textkb::k_delete)
                t = "←";
            else if (sp == textkb::k_done)
                t = tr(S::kb_done);
            const Font f = sp == textkb::k_char ? Font::title : Font::small;
            c.text_center(f, kx + ww / 2, yy + (kh - ui::font_height(f)) / 2, t, sel ? col::on_accent : col::text);
        }
    const int g[] = {G_CROSS, G_SQUARE, G_TRIANGLE, G_CIRCLE};
    const S l[] = {S::hint_type, S::hint_delete, S::kb_space, S::hint_back};
    draw_hints(c, g, l, 4);
}

// ---- Thanks & Support -------------------------------------------------------------------------
void App::input_thanks(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return back();
    const int pages = n_names_ / 48 + 1;
    if (p & (pad::kR1 | kRight | kDown))
        thanks_page_ = (thanks_page_ + 1) % pages, platform::blip(platform::Blip::move);
    if (p & (pad::kL1 | kLeftB | kUp))
        thanks_page_ = (thanks_page_ + pages - 1) % pages, platform::blip(platform::Blip::move);
}

void App::draw_thanks(Canvas &c) noexcept
{
    load_supporters();
    draw_frame(c, nullptr);
    // a heart, drawn (two circles and a triangle)
    const int hx = kLeft + 30, hy = 130;
    c.circle(hx, hy, 22, col::bad);
    c.circle(hx + 34, hy, 22, col::bad);
    for (int i = 0; i < 39; ++i)
        c.fill(hx - 22 + i, hy + 6 + i, 78 - 2 * i, 1, col::bad);
    // the title size: the big sizes carry only ASCII, and translations need the text sizes
    c.text(Font::title, kLeft + 110, 108, tr(S::thanks_title), col::text, 1100);
    char b[200];
    std::snprintf(b, sizeof b, tr(S::thanks_count), n_names_, n_anonymous_);
    c.text(Font::body, kLeft, 210, b, col::muted, 1100);
    c.text(Font::small, kLeft, 260, tr(S::thanks_text), col::muted, 1100);
    const int vh = c.text_wrap(Font::small, kLeft, 296, 1100, tr(S::thanks_voluntary), col::muted, 2);
    // the names, most first (the list's own order), three columns of 16
    const int top = 296 + vh + 14 > 340 ? 296 + vh + 14 : 340;
    const int first = thanks_page_ * 48;
    for (int i = first; i < n_names_ && i < first + 48; ++i)
    {
        const int k = i - first;
        c.text(Font::small, kLeft + (k / 16) * 370, top + (k % 16) * 38, names_[i], col::text, 350);
    }
    // two QR codes: Ko-fi and the site's thanks page (scan with a phone)
    static std::uint8_t qr[qrcodegen_BUFFER_LEN_MAX], tmp[qrcodegen_BUFFER_LEN_MAX];
    const char *urls[2] = {kofi_, thanks_url_};
    const S labels[2] = {S::thanks_kofi, S::thanks_more};
    for (int i = 0; i < 2; ++i)
    {
        const int x = 1360, y = 150 + i * 420;
        c.text(Font::body, x, y, tr(labels[i]), col::text, 480);
        if (qrcodegen_encodeText(urls[i], tmp, qr, qrcodegen_Ecc_MEDIUM, 1, 20, qrcodegen_Mask_AUTO, true))
        {
            const int size = qrcodegen_getSize(qr);
            const int module = 300 / (size + 4) > 2 ? 300 / (size + 4) : 2;
            c.qr(qr, x, y + 50, module);
        }
    }
    c.text(Font::small, 1360, 990, tr(S::thanks_scan), col::muted);
    const int g[] = {G_R1, G_CIRCLE};
    const S l[] = {S::hint_next, S::hint_back};
    draw_hints(c, g, l, 2);
}

// ---- the first-run guide and the controls -----------------------------------------------------
void App::input_welcome(std::uint32_t p) noexcept
{
    if ((p & pad::kCircle) || ((p & pad::kCross) && welcome_page_ >= 2))
    {
        settings_.welcome_done = true;
        save();
        welcome_page_ = 0;
        platform::blip(platform::Blip::choose);
        return back();
    }
    if (p & (pad::kCross | kRight))
        welcome_page_ = welcome_page_ < 2 ? welcome_page_ + 1 : 2, platform::blip(platform::Blip::move);
    if ((p & kLeftB) && welcome_page_ > 0)
        --welcome_page_, platform::blip(platform::Blip::move);
}

void App::draw_welcome(Canvas &c) noexcept
{
    draw_frame(c, nullptr);
    c.image(logo_, 1480, 330, 255);
    c.text(Font::big, kLeft, 140, tr(S::app_name), col::text);
    const S pages[] = {S::wel_1, S::wel_2, S::wel_3};
    c.text_wrap(Font::title, kLeft, 330, 1200, tr(pages[welcome_page_ % 3]), col::text);
    // page dots
    for (int i = 0; i < 3; ++i)
        c.circle(kLeft + 14 + i * 40, 820, 10, i == welcome_page_ ? col::accent : col::panel_hi);
    c.text_wrap(Font::small, kLeft, 870, 1500, tr(S::wel_terms), col::muted, 4);
    const int g[] = {G_CROSS, G_CIRCLE};
    const S l[] = {welcome_page_ >= 2 ? S::wel_got_it : S::hint_next, S::hint_skip};
    draw_hints(c, g, l, 2);
}

void App::input_help(std::uint32_t p) noexcept
{
    // As the app opens: only ✕ "Got it" goes on (read, not skipped past by any button)
    if (help_landing_)
    {
        if (p & pad::kCross)
        {
            platform::blip(platform::Blip::choose);
            landing_done();
        }
        return;
    }
    if (p & (pad::kCircle | pad::kTriangle | pad::kCross))
        back();
}

void App::draw_help(Canvas &c) noexcept
{
    // The controls in a game (TOUCHPAD + one button, with the buttons drawn), then the menus'
    draw_frame(c, tr(S::help_title));
    int y = 200;
    y += draw_controls(c, kLeft, y, 1640) + 20;
    c.text_wrap(Font::small, kLeft, y, 1640, tr(S::help_move), col::muted, 2);
    const int g[] = {help_landing_ ? G_CROSS : G_CIRCLE};
    const S l[] = {help_landing_ ? S::card_got_it : S::hint_back};
    draw_hints(c, g, l, 1);
}
} // namespace play
