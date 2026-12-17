// PS5Upload Play - the app: screens, controller navigation, and the guest and host roles.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include "../../third_party/qrcodegen/qrcodegen.h"
#include "../core/chord.hpp"
#include "../core/notice.hpp"
#include "../core/proto.hpp"
#include "../ui/i18n.hpp"
#include "../ui/strings.hpp"
#include "log.hpp"
#include "pick.hpp"
#include "platform.hpp"
#include "route_pick.hpp"
#include "route_ui.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>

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

constexpr int kLeft = 140;     // left margin of every screen
constexpr int kTop = 96;       // title line
constexpr int kContent = 240;  // first row
constexpr std::uint32_t kUp = pad::kUp, kDown = pad::kDown, kLeftB = pad::kLeft, kRight = pad::kRight;
constexpr std::uint32_t kDirs = kUp | kDown | kLeftB | kRight;

// Glyph ids for hint bars
enum : int
{
    G_CROSS = static_cast<int>(Canvas::Glyph::cross),
    G_CIRCLE = static_cast<int>(Canvas::Glyph::circle),
    G_SQUARE = static_cast<int>(Canvas::Glyph::square),
    G_TRIANGLE = static_cast<int>(Canvas::Glyph::triangle),
    G_OPTIONS = static_cast<int>(Canvas::Glyph::options),
};

const char *kPad[] = {"1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", ":"};
constexpr int kPadKeys = 14; // 12 + delete + OK

struct PickItem
{
    enum Kind : std::uint8_t
    {
        found,
        used,
        type,
    } kind;
    char addr[64];
    std::uint16_t port;
    char name[65];
    const Host *host;
    bool tailnet;
    char id[72];
    bool yours; // the engine says this PS5 is one of its own (`you.known`)
};

int pick_items(const net::Answer *found, int n_found, const Settings &s, PickItem *out, int cap) noexcept
{
    int n = 0;
    for (int i = 0; i < n_found && n < cap - 1; ++i)
    {
        PickItem &p = out[n++];
        p = PickItem{};
        p.kind = PickItem::found;
        net::ip_text(found[i].ip_be, p.addr);
        p.port = found[i].info.port;
        p.tailnet = found[i].tailnet;
        std::snprintf(p.id, sizeof p.id, "%s", found[i].info.id);
        p.yours = found[i].info.you_known;
        std::snprintf(p.name, sizeof p.name, "%s", found[i].info.name[0] ? found[i].info.name : p.addr);
    }
    const Host *recent[Settings::kHosts];
    const int nr = s.recent(recent, Settings::kHosts);
    for (int i = 0; i < nr && n < cap - 1; ++i)
    {
        bool dup = false;
        for (int k = 0; k < n; ++k)
            dup = dup || (out[k].port == recent[i]->port && !std::strcmp(out[k].addr, recent[i]->addr));
        if (dup)
            continue;
        PickItem &p = out[n++];
        p = PickItem{};
        p.kind = PickItem::used;
        std::snprintf(p.addr, sizeof p.addr, "%s", recent[i]->addr);
        p.port = recent[i]->port;
        std::snprintf(p.name, sizeof p.name, "%s", recent[i]->name[0] ? recent[i]->name : recent[i]->addr);
        p.host = recent[i];
        std::snprintf(p.id, sizeof p.id, "%s", recent[i]->id);
    }
    PickItem &t = out[n++];
    t = PickItem{};
    t.kind = PickItem::type;
    return n;
}

int clampi(int v, int lo, int hi) noexcept
{
    return v < lo ? lo : v > hi ? hi : v;
}

// What names a row of the computers' list (stay::Kept): the computer, not its place in the list
// (a look that one computer did not answer takes its row away and shifts the others).
void pick_key(const PickItem &it, char *out, std::size_t cap) noexcept
{
    if (it.kind == PickItem::type)
        std::snprintf(out, cap, "type");
    else
        std::snprintf(out, cap, "%d|%s|%u", static_cast<int>(it.kind), it.addr, static_cast<unsigned>(it.port));
}
} // namespace

App::App(const char *version, ui::Image bg, ui::Image logo) noexcept : version_{version}, bg_{bg}, logo_{logo}
{
    pthread_mutex_init(&disc_lock_, nullptr);
    pthread_mutex_init(&helper_lock_, nullptr);
    pthread_mutex_init(&token_lock_, nullptr);
    std::size_t cap = 0;
    std::uint8_t *b = platform::message_buffer(0, &cap);
    static Guest guest(platform::sinks(), b, cap);
    guest_ = &guest;
    b = platform::message_buffer(1, &cap);
    static Companion host(b, cap);
    host_ = &host;
    static RoomsNet rooms_net;
    rooms_net_ = &rooms_net;
}

void App::load_settings() noexcept
{
    char path[160], text[4096];
    std::snprintf(path, sizeof path, "%s/settings.txt", platform::data_dir());
    const long n = platform::read_file(path, text, sizeof text - 1);
    if (n > 0)
        settings_.parse(text, static_cast<std::size_t>(n));
    platform::music(settings_.music, settings_.music_volume);
    platform::sounds(settings_.sounds);
    apply_language();
    load_hubs();
    easy_init();
    load_device();
    rooms_net_->init(hubs_.current().url);
    load_resume();
    // Every time the app opens: the controls first (✕ "Got it"), then the first run's three short
    // pages (Settings › How it works shows them again) or what the app was opened for.
    if (!fake_.on)
    {
        help_landing_ = true;
        screen_ = Screen::help;
        depth_ = 0;
        dirty_ = true;
    }
    else
        take_intent();
}

void App::landing_done() noexcept
{
    help_landing_ = false;
    screen_ = Screen::home;
    depth_ = 0;
    sel_ = 0;
    dirty_ = true;
    if (!settings_.welcome_done)
        go(Screen::welcome);
    else
        take_intent();
}

void App::set_language(const char *code) noexcept
{
    std::snprintf(settings_.language, sizeof settings_.language, "%s", code);
    apply_language();
    dirty_ = true;
}

void App::apply_language() noexcept
{
    static bool names_loaded = false;
    std::size_t len = 0;
    if (!names_loaded)
    {
        const std::uint8_t *d = platform::asset("i18n/names.bin", &len);
        names_loaded = d && ui::i18n::load_names(d, len);
    }
    // The choice in Settings, else the console's own language, else English.
    int lang = ui::i18n::find(settings_.language);
    if (lang < 0)
        lang = ui::i18n::from_system_id(platform::system_language());
    language_ = lang;
    if (lang == 0)
    {
        ui::i18n::use_english();
        return;
    }
    char path[48];
    std::snprintf(path, sizeof path, "i18n/%s.bin", ui::i18n::code(lang));
    const std::uint8_t *d = platform::asset(path, &len);
    // A file made for other strings is not used: the ids would shift and a translation would get
    // another string's %s or %d.
    if (!d || !ui::i18n::load(d, len) || ui::i18n::strings() != static_cast<std::uint32_t>(ui::S::count_))
    {
        log("i18n: %s unreadable or made for other strings: English", path);
        ui::i18n::use_english();
        language_ = 0;
        return;
    }
    log("i18n: %s", ui::i18n::code(lang));
}

void App::save() noexcept
{
    char path[160], text[4096];
    std::snprintf(path, sizeof path, "%s/settings.txt", platform::data_dir());
    const std::size_t n = settings_.write(text, sizeof text);
    if (!platform::write_file(path, text, n))
        log("settings: could not save %s", path);
}

void App::on_token(const char *addr, std::uint16_t port, const char *token, void *ctx) noexcept
{
    auto *app = static_cast<App *>(ctx);
    // Called on the companion's thread: only handed over. The settings and settings.txt are the
    // main thread's (take_tokens), so nothing is changed or saved from two threads at once.
    pthread_mutex_lock(&app->token_lock_);
    if (app->n_tokens_ == 4)
    {
        // the oldest makes room (the newest token is the one the engine takes)
        for (int i = 1; i < 4; ++i)
            app->tokens_[i - 1] = app->tokens_[i];
        --app->n_tokens_;
    }
    TokenNote &t = app->tokens_[app->n_tokens_++];
    std::snprintf(t.addr, sizeof t.addr, "%s", addr);
    t.port = port;
    std::snprintf(t.token, sizeof t.token, "%s", token);
    pthread_mutex_unlock(&app->token_lock_);
}

void App::take_tokens() noexcept
{
    TokenNote got[4];
    pthread_mutex_lock(&token_lock_);
    const int n = n_tokens_;
    for (int i = 0; i < n; ++i)
        got[i] = tokens_[i];
    n_tokens_ = 0;
    pthread_mutex_unlock(&token_lock_);
    for (int i = 0; i < n; ++i)
    {
        // kept by the engine's id when known (an address change is no re-pair); a Tailscale
        // forward on this console is never remembered as the computer's address
        Host *h = host_id_[0] ? settings_.remember_id(host_id_, host_addr_[0] ? host_addr_ : got[i].addr,
                                                     host_addr_[0] ? host_port_ : got[i].port, nullptr)
                              : settings_.remember(got[i].addr, got[i].port, nullptr);
        if (h)
            std::snprintf(h->token, sizeof h->token, "%s", got[i].token);
    }
    if (n)
        save();
}

// ---- navigation -----------------------------------------------------------------------------
void App::go(Screen s) noexcept
{
    if (depth_ < 8)
    {
        // the row the cursor is on here, to come back to it (settle_back)
        stack_kept_[depth_] = kept_;
        stack_[depth_++] = screen_;
    }
    screen_ = s;
    sel_ = 0;
    kept_ = stay::Kept{};
    kept_lost_us_ = 0;
    dirty_ = true;
    if (s == Screen::pick)
        start_discovery();
}

void App::back() noexcept
{
    platform::blip(platform::Blip::back);
    if (screen_ == Screen::host)
        stop_host();
    // (discovery runs while the home or pick screen is up: easy_frame)
    stay::Kept was;
    if (depth_ > 0)
    {
        --depth_;
        screen_ = stack_[depth_];
        was = stack_kept_[depth_];
    }
    else
        screen_ = Screen::home;
    sel_ = 0;
    kept_ = stay::Kept{};
    kept_lost_us_ = 0;
    dirty_ = true;
    settle_back(was);
    if (screen_ == Screen::pick)
        start_discovery();
}

void App::start_discovery() noexcept
{
    // Never waits for a round in progress (a look takes 1.5 s and more): a thread that was told
    // to stop and has not noticed yet simply carries on; one that ended is replaced (Worker).
    disc_.want(true);
    disc_.pump(discovery_main, this);
}

void *App::discovery_main(void *self) noexcept
{
    auto *app = static_cast<App *>(self);
    while (app->disc_.keep())
    {
        std::uint32_t uni[Settings::kHosts];
        int nu = 0;
        // the remembered computers, as the main thread last listed them (easy_frame)
        char hosts[Settings::kHosts][64];
        pthread_mutex_lock(&app->disc_lock_);
        const int nr = app->n_disc_hosts_;
        std::memcpy(hosts, app->disc_hosts_, sizeof hosts);
        pthread_mutex_unlock(&app->disc_lock_);
        for (int i = 0; i < nr; ++i)
            if (net::resolve(hosts[i], &uni[nu]))
                ++nu;
        // The helper (when it runs) knows the engines in its mesh, Tailscale ones too.
        helper::Engine eng[8];
        const int ne = helper::mesh(eng, 8);
        for (int i = 0; i < ne && nu < Settings::kHosts; ++i)
            if (!eng[i].tailnet && net::resolve(eng[i].addr, &uni[nu]))
                ++nu;
        net::Answer a[8];
        int n = net::discover(uni, nu, 1500, a, 8);
        for (int i = 0; i < ne && n < 8; ++i)
        {
            std::uint32_t ip = 0;
            if (!net::resolve(eng[i].addr, &ip))
                continue;
            bool known = false;
            for (int k = 0; k < n; ++k)
                known = known || a[k].ip_be == ip;
            if (known)
                continue;
            net::Answer x{};
            x.ip_be = ip;
            x.tailnet = eng[i].tailnet;
            x.info.port = eng[i].port ? eng[i].port : 19113;
            std::snprintf(x.info.name, sizeof x.info.name, "%s", eng[i].name);
            std::snprintf(x.info.version, sizeof x.info.version, "%s", eng[i].version);
            std::snprintf(x.info.id, sizeof x.info.id, "%s", eng[i].id);
            a[n++] = x;
        }
        pthread_mutex_lock(&app->disc_lock_);
        std::memcpy(app->found_, a, sizeof(net::Answer) * static_cast<std::size_t>(n));
        app->n_found_ = n;
        app->disc_done_once_ = true;
        app->dirty_ = true;
        pthread_mutex_unlock(&app->disc_lock_);
        // Thanks & Support: the engine's supporter list when it is newer than the app's (once a run)
        for (int i = 0; i < n && !app->support_checked_; ++i)
            if (!a[i].tailnet)
            {
                char ip[16];
                net::ip_text(a[i].ip_be, ip);
                app->refresh_support(ip, a[i].info.port);
            }
        // 3 s to the next look; "look again" (the pick screen's square) cuts it short
        for (int i = 0; i < 30 && app->disc_.keep() && !app->disc_.take_kick(); ++i)
            net::sleep_ms(100);
    }
    app->disc_.finished();
    return nullptr;
}

void App::refresh_support(const char *addr, std::uint16_t port) noexcept
{
    support_checked_ = true;
    static char body[16384];
    if (net::http_get(addr, port, "/api/support", body, sizeof body, 2000) != 200)
        return; // an older engine: the app's own list stays
    // the list itself is read when Thanks opens (load_supporters)
    const std::size_t len = std::strlen(body);
    if (len < 10 || std::strstr(body, "\"names\"") == nullptr)
        return;
    char path[160];
    std::snprintf(path, sizeof path, "%s/supporters.json", platform::data_dir());
    char old[64] = {};
    const long ol = platform::read_file(path, old, sizeof old - 1);
    if (ol > 0 && !std::strncmp(old, body, sizeof old - 1))
        return;
    if (platform::write_file(path, body, len, 0644)) // names shown on Thanks: nothing private
        log("app: the supporter list from PS5Upload at %s kept", addr);
}

void App::remember_current() noexcept
{
    const char *name = engine_name_[0] ? engine_name_ : nullptr;
    if (host_id_[0])
        settings_.remember_id(host_id_, host_addr_[0] ? host_addr_ : addr_, host_addr_[0] ? host_port_ : port_, name);
    else if (std::strcmp(addr_, "127.0.0.1") != 0)
        settings_.remember(addr_, port_, name);
    save();
}

void App::start_join(const char *code) noexcept
{
    // Asks to be remembered (Play again) and names the waiting room (easy.cpp).
    // Every address discovery found for this engine is a way to it (docs/ROUTES.md), easy.cpp.
    // A code with "Watch only" asks to watch (an engine from before viewers seats a player: the
    // guest leaves then and says so, guest.cpp).
    JoinExtras x = default_extras();
    x.viewer = code && *code && code_watch_;
    start_join_how(code, x);
}

bool App::code_waits_for_computer() const noexcept
{
    return code_hub_ && !for_host_ && depth_ > 0 && stack_[depth_ - 1] == Screen::code;
}

void App::start_find() noexcept
{
    // The fake rooms (pictures, tests) have no hub: the computers on this network, as before.
    finding_ = fake_.on ? 0 : rooms_net_->find(code_);
    dirty_ = true;
    if (!finding_)
    {
        go(Screen::pick);
        return;
    }
    rooms_net_->start();
    log("app: looking for the code's room on the hub");
}

void App::found_code() noexcept
{
    finding_ = 0;
    dirty_ = true;
    if (screen_ != Screen::code)
        return; // the person went on meanwhile
    switch (rv_.find)
    {
    case rooms::Find::found:
    {
        // Knocked on as a friend's room (the notice, a password, the host's say), with the code
        // sealed in the knock (join_card).
        const rooms::Card k = rv_.found;
        std::snprintf(code_room_, sizeof code_room_, "%s", k.room);
        std::snprintf(code_for_room_, sizeof code_for_room_, "%s", code_);
        std::snprintf(handed_pw_room_, sizeof handed_pw_room_, "%s", k.room); // the phone's password is for it
        log("app: the code's room is on the hub (%s, %d of %d)", k.pw ? "a password" : "no password", k.in, k.max);
        choose_card(k, code_watch_);
        return;
    }
    case rooms::Find::slow:
        std::snprintf(note_, sizeof note_, "%s", tr(S::why_slow_down));
        note_until_ = net::now_us() + 5000000;
        platform::blip(platform::Blip::bad);
        return;
    case rooms::Find::none:
        // No room on the hub has it (or a hub from before codes): it may still be a computer's on
        // this network (an engine from before codes puts none on the hub).
        std::snprintf(note_, sizeof note_, "%s", tr(S::code_no_room));
        note_until_ = net::now_us() + 6000000;
        [[fallthrough]];
    case rooms::Find::failed:
        std::memset(handed_pw_, 0, sizeof handed_pw_); // the phone's password was for a room
        log("app: the code's room is not on the hub; the computers on this network");
        go(Screen::pick);
        return;
    }
}

void App::start_host() noexcept
{
    remember_current();
    const Host *h = host_id_[0] ? settings_.find_id(host_id_) : settings_.find(addr_, port_);
    // Nothing here waits: a channel still busy with the last computer (inside a dial) ends by
    // itself, and the new one starts when it has (Companion::pump, each frame).
    // a one-time grant from the helper pairs without a code (used only when no token is kept)
    host_->set_hello(h && h->token[0] ? "" : host_grant_, app_id_);
    host_grant_[0] = 0;
    host_->start(addr_, port_, h ? h->token : "", version_, on_token, this);
    if (!helper_work_.wanted())
    {
        pthread_mutex_lock(&helper_lock_);
        helper_ = HelperState{};
        pthread_mutex_unlock(&helper_lock_);
        helper_work_.want(true);
        helper_work_.kick(); // a watch that had not noticed its stop yet asks again now
        helper_work_.pump(helper_main, this);
    }
    log("app: host channel to %s:%u (%s)", addr_, static_cast<unsigned>(port_), h && h->token[0] ? "paired" : "not paired");
}

void App::stop_host() noexcept
{
    // Only flags: the channel's thread may be in a dial and the helper watch in an HTTP ask, and
    // this is the screen's thread (○, Home, Try again). Both end by themselves (the channel says
    // "app closed" on its way out) and are reaped in host_pump().
    host_->stop();
    helper_work_.want(false);
}

void App::host_pump() noexcept
{
    host_->pump();
    helper_work_.pump(helper_main, this);
}

void *App::helper_main(void *self) noexcept
{
    auto *app = static_cast<App *>(self);
    std::uint64_t next_rp = 0;
    while (app->helper_work_.keep())
    {
        if (app->helper_work_.take_kick())
            next_rp = 0; // the host screen opened again: ask now
        const std::uint64_t now = net::now_us();
        pthread_mutex_lock(&app->helper_lock_);
        const bool waiting = !std::strcmp(app->helper_.pin.state, "waiting");
        pthread_mutex_unlock(&app->helper_lock_);
        if (now >= next_rp)
        {
            next_rp = now + 3000000;
            helper::Rp rp;
            const bool ok = helper::rp(rp);
            pthread_mutex_lock(&app->helper_lock_);
            if (app->helper_.present == -1 || ok != (app->helper_.present == 1))
                log("helper: app API %s", ok ? "answers" : "not there (the app works without it)");
            app->helper_.present = ok ? 1 : 0;
            app->helper_.rp_known = ok;
            if (ok)
                app->helper_.rp = rp;
            app->dirty_ = true;
            pthread_mutex_unlock(&app->helper_lock_);
        }
        if (waiting)
        {
            // The PIN's state, once a second while it is up (paired, failed, timeout end it).
            helper::Pin pin;
            if (helper::pin_get(pin))
            {
                pthread_mutex_lock(&app->helper_lock_);
                if (!std::strcmp(pin.state, "paired"))
                    app->helper_.paired_until_us = net::now_us() + 10000000;
                app->helper_.pin = pin;
                app->dirty_ = true;
                pthread_mutex_unlock(&app->helper_lock_);
            }
        }
        for (int i = 0; i < 10 && app->helper_work_.keep(); ++i)
            net::sleep_ms(100);
    }
    app->helper_work_.finished();
    return nullptr;
}

void App::refresh_helper_view() noexcept
{
    if (fake_.on)
    {
        helper_view_ = HelperState{};
        helper_view_.present = fake_.helper_present;
        helper_view_.rp_known = fake_.helper_present == 1;
        helper_view_.rp = fake_.rp;
        helper_view_.pin = fake_.pin;
        return;
    }
    helper_view_ = helper_state();
    if (!std::strcmp(helper_view_.pin.state, "paired") && net::now_us() > helper_view_.paired_until_us)
        std::snprintf(helper_view_.pin.state, sizeof helper_view_.pin.state, "%s", "idle");
}

App::HelperState App::helper_state() noexcept
{
    pthread_mutex_lock(&helper_lock_);
    HelperState h = helper_;
    pthread_mutex_unlock(&helper_lock_);
    return h;
}

void App::leave_game() noexcept
{
    platform::stream_pad(nullptr);
    join_wait_.on = false;
    guest_->leave();
}

GuestView App::guest_view() noexcept
{
    if (fake_.on)
        return fake_.guest;
    if (join_wait_.on)
    {
        // the last join is still stopping; this one starts when it has: "Connecting"
        GuestView v;
        v.phase = GuestView::connecting;
        v.phase_since_us = join_wait_.since;
        return v;
    }
    return guest_->view();
}

CompanionView App::host_view() noexcept
{
    return fake_.on ? fake_.host : host_->view();
}

// ---- input --------------------------------------------------------------------------------
void App::on_input(std::uint32_t p, std::uint32_t held, std::uint64_t now) noexcept
{
    // Held directions repeat (after 400 ms, every 110 ms).
    const std::uint32_t dirs = held & kDirs;
    if (p & kDirs)
    {
        rep_bits_ = p & kDirs;
        rep_next_ = now + 400000;
    }
    else if (dirs && dirs == rep_bits_ && now >= rep_next_)
    {
        p |= dirs;
        rep_next_ = now + 110000;
    }
    else if (!dirs)
        rep_bits_ = 0;
    // With TOUCHPAD held, L1 / R1 / △ / □ / OPTIONS are a shortcut's (core/chord.hpp), never a
    // press in the menu or chat that is open.
    if ((held & pad::kTouchpad) && screen_ == Screen::playing)
        p &= ~Chords::kPartners;
    // The host's own voice on the TV: TOUCHPAD + L1 the mic on / off, hold TOUCHPAD + R1 to talk
    // (host_voice_frame), as in a game; never a tab switch then.
    hv_held_ = hv_on_ ? held : 0;
    if (hv_on_ && (held & pad::kTouchpad))
    {
        if (p & pad::kL1)
            host_mic_switch(!hv_mic_);
        p &= ~Chords::kPartners;
    }
    if (!p)
        return;
    dirty_ = true;
    // The controls, as the app opens: ✕ goes on (nothing else leaves it)
    if (help_landing_ && screen_ == Screen::help)
        return input_help(p);
    if ((p & pad::kOptions) && screen_ != Screen::playing && screen_ != Screen::settings && screen_ != Screen::hubs &&
        screen_ != Screen::keyboard && screen_ != Screen::notice && screen_ != Screen::confirm &&
        screen_ != Screen::host_chat)
    {
        platform::blip(platform::Blip::choose);
        go(Screen::settings);
        return;
    }
    switch (screen_)
    {
    case Screen::home: input_home(p); break;
    case Screen::pick: input_pick(p); break;
    case Screen::way: input_way(p); break;
    case Screen::code: input_code(p); break;
    case Screen::address: input_address(p); break;
    case Screen::joining: input_joining(p); break;
    case Screen::playing:
        // the controller is the friend's game's, except while the Room menu is open
        if (cp_.open)
            chat_input(p);
        else if (pad_help_open_)
        {
            // The controls: ✕ "Got it" (the first time only ✕; then ○ too). The game gets
            // nothing while it is up, and the ✕ that closes it never reaches the game (padio).
            if (p & (settings_.pad_help_seen ? (pad::kCross | pad::kCircle | pad::kOptions) : pad::kCross))
            {
                pad_help_open_ = false;
                if (!settings_.pad_help_seen)
                {
                    settings_.pad_help_seen = true;
                    save();
                }
                platform::blip(platform::Blip::back);
            }
        }
        else if (ov_open_)
            input_overlay(p);
        else if ((p & pad::kCross) && ps_card_now(guest_view()))
        {
            // the big "To press PS" card's "Got it" (✕ reaches the game too: the card is not the
            // controller's, so the chord works while it shows)
            settings_.ps_card_done = true;
            save();
            platform::blip(platform::Blip::choose);
        }
        else if (guest_view().role.viewer() && (p & (pad::kCross | pad::kOptions)))
        {
            // Watching: the controller is never the game's, so ✕ or OPTIONS opens the Room menu
            // straight away (leave, who is in the room, chat).
            ov_open_ = true;
            ov_sel_ = 0;
            ov_leave_until_ = 0;
            ov_opened_us_ = now;
            guest_->chat_read();
            platform::blip(platform::Blip::choose);
        }
        break;
    case Screen::host: input_host(p); break;
    case Screen::settings: input_settings(p); break;
    case Screen::hubs: input_hubs(p); break;
    case Screen::rooms: input_rooms(p); break;
    case Screen::details: input_details(p); break;
    case Screen::filter: input_filter(p); break;
    case Screen::keyboard: input_keyboard(p, held); break;
    case Screen::notice: input_notice(p); break;
    case Screen::thanks: input_thanks(p); break;
    case Screen::welcome: input_welcome(p); break;
    case Screen::help: input_help(p); break;
    case Screen::terms: input_terms(p); break;
    case Screen::confirm: input_confirm(p); break;
    case Screen::menu: input_menu(p); break;
    case Screen::host_start: input_host_start(p); break;
    case Screen::assign: input_assign(p); break;
    case Screen::host_chat: chat_input(p); break;
    }
}

void App::input_home(std::uint32_t p) noexcept
{
    // Games nearby, an invite and Play again first (easy.cpp), then the home screen's own rows.
    EasyRow easy[kEasyRows];
    const int ne = easy_rows(easy, kEasyRows);
    const int n = ne + kHomeN;
    // The cursor stays on its row: a game that shows up or goes above it (every look for
    // computers may add or drop one) must not put ✕ on another row.
    const auto key_of = [&](int i, char *out, std::size_t cap) { home_key(easy, ne, i, out, cap); };
    bool lost = false;
    sel_ = stay::keep_row(kept_, static_cast<int>(Screen::home), sel_, n, key_of, &lost);
    if (p & kUp)
        sel_ = (sel_ + n - 1) % n, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % n, platform::blip(platform::Blip::move);
    sel_ = clampi(sel_, 0, n - 1);
    stay::mark_row(kept_, static_cast<int>(Screen::home), sel_, n, key_of);
    if (lost)
        kept_lost_us_ = net::now_us();
    lost = stay::too_soon(kept_lost_us_, net::now_us());
    if (p & pad::kTriangle)
    {
        // The phone code again after its time ran out.
        room_paused_ = false;
        room_.arm();
        platform::blip(platform::Blip::choose);
    }
    if (lost && (p & pad::kCross))
    {
        // the row ✕ was pressed for went a moment ago: not done to the row now under it
        platform::blip(platform::Blip::bad);
        return;
    }
    if ((p & pad::kCross) && sel_ < ne)
    {
        easy_choose(easy[sel_]);
        return;
    }
    if (p & pad::kCross)
    {
        platform::blip(platform::Blip::choose);
        switch (kHomeRows[clampi(sel_ - ne, 0, kHomeN - 1)])
        {
        case HomeRow::join: for_host_ = false, open_rooms(); break;
        case HomeRow::host:
            for_host_ = true;
            hs_auto_ = true; // "Host a room" opens by itself when the room is closed
            if (!host_auto())
                go(Screen::pick);
            break;
        case HomeRow::settings: go(Screen::settings); break;
        case HomeRow::thanks: go(Screen::thanks); break;
        case HomeRow::exit:
            take_tokens();
            save();
            platform::exit_app();
        }
    }
}

void App::input_pick(std::uint32_t p) noexcept
{
    PickItem items[20];
    pthread_mutex_lock(&disc_lock_);
    const int n = pick_items(found_, n_found_, settings_, items, 20);
    pthread_mutex_unlock(&disc_lock_);
    if (p & pad::kCircle)
        return back();
    // The cursor stays on its computer while the list changes with every look.
    const auto key_of = [&](int i, char *out, std::size_t cap) { pick_key(items[i], out, cap); };
    bool lost = false;
    sel_ = stay::keep_row(kept_, static_cast<int>(Screen::pick), sel_, n, key_of, &lost);
    if (p & kUp)
        sel_ = (sel_ + n - 1) % n, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % n, platform::blip(platform::Blip::move);
    sel_ = clampi(sel_, 0, n - 1);
    stay::mark_row(kept_, static_cast<int>(Screen::pick), sel_, n, key_of);
    if (lost)
        kept_lost_us_ = net::now_us();
    lost = stay::too_soon(kept_lost_us_, net::now_us());
    const PickItem &it = items[sel_];
    if (lost && (p & (pad::kCross | pad::kTriangle)))
    {
        // the computer ✕ or △ was pressed for left the list a moment ago
        platform::blip(platform::Blip::bad);
        return;
    }
    if ((p & pad::kTriangle) && it.kind == PickItem::used && it.host)
    {
        // said in words first: its pairing goes with it
        confirm_ = Confirm{};
        confirm_.act = Confirm::forget_host;
        std::snprintf(confirm_.host_addr, sizeof confirm_.host_addr, "%s", it.host->addr);
        confirm_.host_port = it.host->port;
        confirm_.sel = 1; // Cancel first
        std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::forget_one_q),
                      it.host->name[0] ? it.host->name : it.host->addr);
        platform::blip(platform::Blip::choose);
        go(Screen::confirm);
        return;
    }
    if (p & pad::kSquare)
    {
        // look again now (the thread's wait is cut short; nothing here waits for it)
        disc_.kick();
        start_discovery();
        return;
    }
    if (!(p & pad::kCross))
        return;
    platform::blip(platform::Blip::choose);
    if (it.kind == PickItem::type)
    {
        std::snprintf(typed_, sizeof typed_, "%s", "");
        go(Screen::address);
        return;
    }
    std::snprintf(addr_, sizeof addr_, "%s", it.addr);
    port_ = it.port;
    std::snprintf(engine_name_, sizeof engine_name_, "%s", it.kind == PickItem::found ? it.name : (it.host ? it.host->name : ""));
    std::snprintf(host_id_, sizeof host_id_, "%s", it.id);
    std::snprintf(join_id_, sizeof join_id_, "%s", it.id);
    std::snprintf(host_addr_, sizeof host_addr_, "%s", it.addr);
    host_port_ = it.port;
    // As Play again remembers it (the engine, not the helper's forward below).
    target_ = JoinTarget{};
    std::snprintf(target_.addr, sizeof target_.addr, "%s", it.addr);
    target_.port = it.port;
    target_.tailnet = it.kind == PickItem::found && it.tailnet;
    std::snprintf(target_.name, sizeof target_.name, "%s", engine_name_);
    if (it.kind == PickItem::found && it.tailnet)
    {
        // Over Tailscale the app dials the helper's forward on this console.
        std::uint16_t local = 0;
        char err[32];
        if (!helper::forward(it.addr, it.port, &local, err, sizeof err))
        {
            std::snprintf(note_, sizeof note_, tr(S::pick_tailnet_fail), it.name, err);
            note_until_ = net::now_us() + 6000000;
            platform::blip(platform::Blip::bad);
            return;
        }
        log("app: %s over Tailscale through the helper's port %u", it.name, static_cast<unsigned>(local));
        std::snprintf(addr_, sizeof addr_, "%s", "127.0.0.1");
        port_ = local;
    }
    disc_.want(false);
    if (for_host_)
    {
        start_host();
        go(Screen::host);
    }
    else if (code_waits_for_computer())
        start_join(code_); // the code was typed already
    else
        go(Screen::way);
}

void App::input_way(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return back();
    if (p & (kUp | kDown))
        sel_ ^= 1, platform::blip(platform::Blip::move);
    if (p & pad::kCross)
    {
        platform::blip(platform::Blip::choose);
        if (sel_ == 0)
        {
            code_[0] = 0;
            code_watch_ = false;
            code_hub_ = false; // a computer is picked: the code goes to it
            go(Screen::code);
        }
        else
            start_join("");
    }
}

void App::input_code(std::uint32_t p) noexcept
{
    // 31 letters and digits + delete (index 31) on 4 rows of 8; Join (32) below.
    constexpr int kCols = 8, kKeys = 32;
    if (p & pad::kCircle)
    {
        finding_ = 0; // its answer, when it comes, is for nobody
        std::memset(handed_pw_, 0, sizeof handed_pw_);
        return back();
    }
    if (finding_)
        return; // the hub is being asked: the code stays as it is
    const std::size_t len = std::strlen(code_);
    auto del = [&] {
        if (len)
            code_[len - 1] = 0, platform::blip(platform::Blip::back);
    };
    if (p & pad::kSquare)
        del();
    if (p & kLeftB)
        sel_ = sel_ == kKeys ? sel_ : (sel_ % kCols == 0 ? sel_ + kCols - 1 : sel_ - 1), platform::blip(platform::Blip::move);
    if (p & kRight)
        sel_ = sel_ == kKeys ? sel_ : (sel_ % kCols == kCols - 1 ? sel_ - kCols + 1 : sel_ + 1), platform::blip(platform::Blip::move);
    if (p & kUp)
        sel_ = sel_ == kKeys ? kKeys - kCols + 3 : (sel_ < kCols ? kKeys : sel_ - kCols), platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = sel_ == kKeys ? 3 : (sel_ + kCols >= kKeys ? kKeys : sel_ + kCols), platform::blip(platform::Blip::move);
    const bool full = len == static_cast<std::size_t>(proto::kCodeLen);
    // △: "Watch only" on or off (the join then asks to watch, not for a seat)
    if (p & pad::kTriangle)
    {
        code_watch_ = !code_watch_;
        platform::blip(platform::Blip::choose);
        return;
    }
    if ((p & pad::kCross) && sel_ == kKeys)
    {
        if (full)
        {
            platform::blip(platform::Blip::choose);
            std::memset(handed_pw_, 0, sizeof handed_pw_); // typed here: the phone's is not for it
            if (code_hub_)
                start_find(); // the hub first: the room from any network
            else
                start_join(code_);
        }
        else
            platform::blip(platform::Blip::bad);
        return;
    }
    if (p & pad::kCross)
    {
        if (sel_ == kKeys - 1)
            del();
        else if (!full)
        {
            code_[len] = proto::kCodeAlphabet[sel_];
            code_[len + 1] = 0;
            platform::blip(platform::Blip::choose);
            if (len + 1 == static_cast<std::size_t>(proto::kCodeLen))
                sel_ = kKeys; // straight to Join
        }
        else
            platform::blip(platform::Blip::bad);
    }
}

void App::input_address(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return back();
    const std::size_t len = std::strlen(typed_);
    // 3 columns x 4 rows, then delete (12) and OK (13)
    if (p & kLeftB)
        sel_ = sel_ >= 12 ? (sel_ == 12 ? 13 : 12) : (sel_ % 3 == 0 ? sel_ + 2 : sel_ - 1);
    if (p & kRight)
        sel_ = sel_ >= 12 ? (sel_ == 12 ? 13 : 12) : (sel_ % 3 == 2 ? sel_ - 2 : sel_ + 1);
    if (p & kUp)
        sel_ = sel_ >= 12 ? 9 + (sel_ - 12) * 2 : (sel_ < 3 ? 12 : sel_ - 3);
    if (p & kDown)
        sel_ = sel_ >= 12 ? (sel_ - 12) * 2 : (sel_ + 3 >= 12 ? 12 + (sel_ % 3 == 2 ? 1 : 0) : sel_ + 3);
    if (p & kDirs)
        platform::blip(platform::Blip::move);
    auto del = [&] {
        if (len)
            typed_[len - 1] = 0;
    };
    if (p & pad::kSquare)
        del();
    if ((p & pad::kTriangle) || ((p & pad::kCross) && sel_ == 13))
    {
        char a[64];
        std::uint16_t port = 0;
        if (split_address(typed_, a, sizeof a, &port, 19113))
        {
            std::snprintf(addr_, sizeof addr_, "%s", a);
            port_ = port;
            engine_name_[0] = 0;
            join_id_[0] = 0;
            target_ = JoinTarget{};
            std::snprintf(target_.addr, sizeof target_.addr, "%s", a);
            target_.port = port;
            platform::blip(platform::Blip::choose);
            // replace the keypad with what comes next
            screen_ = stack_[--depth_];
            if (for_host_)
            {
                start_host();
                go(Screen::host);
            }
            else if (code_waits_for_computer())
                start_join(code_); // the code was typed already
            else
                go(Screen::way);
        }
        else
        {
            std::snprintf(note_, sizeof note_, "%s", tr(S::addr_bad));
            note_until_ = net::now_us() + 4000000;
            platform::blip(platform::Blip::bad);
        }
        return;
    }
    if (p & pad::kCross)
    {
        if (sel_ == 12)
            del();
        else if (len + 1 < sizeof typed_ && len < 21)
        {
            typed_[len] = kPad[sel_][0];
            typed_[len + 1] = 0;
        }
        platform::blip(platform::Blip::choose);
    }
}

void App::input_joining(std::uint32_t p) noexcept
{
    const GuestView v = guest_view();
    const bool over = v.phase == GuestView::refused || v.phase == GuestView::ended || v.phase == GuestView::failed;
    if (v.phase == GuestView::name_taken)
    {
        // "Join as Sam (2)" (✕) or another name (□)
        if (p & pad::kCross)
        {
            std::snprintf(join_name_, sizeof join_name_, "%s", v.suggest);
            platform::blip(platform::Blip::choose);
            start_join_how(code_, last_extras_, n_last_ways_ ? last_ways_ : nullptr, n_last_ways_);
            return;
        }
        if (p & pad::kSquare)
        {
            open_keyboard(Kb::name, tr(S::kb_title_name), join_name_[0] ? join_name_ : platform::user_name(), 24, false);
            return;
        }
    }
    if (v.phase == GuestView::password && (p & pad::kCross))
    {
        char t[160];
        std::snprintf(t, sizeof t, tr(S::kb_title_pw), engine_name_[0] ? engine_name_ : v.host);
        open_keyboard(Kb::password, t, "", 64, true);
        return;
    }
    if (over && (p & pad::kSquare))
    {
        // Home: never a dead end
        depth_ = 0;
        screen_ = Screen::home;
        sel_ = 0;
        kept_ = stay::Kept{};
        kept_lost_us_ = 0;
        platform::blip(platform::Blip::back);
        return;
    }
    if (p & pad::kCircle)
    {
        join_wait_.on = false;
        if (!over)
            guest_->leave();
        // back to how they chose to join
        while (depth_ > 0 && screen_ != Screen::way && screen_ != Screen::code)
            screen_ = stack_[--depth_];
        if (screen_ != Screen::way && screen_ != Screen::code)
            screen_ = Screen::home;
        sel_ = 0;
        kept_ = stay::Kept{};
        kept_lost_us_ = 0;
        platform::blip(platform::Blip::back);
        return;
    }
    if ((p & pad::kCross) && over)
    {
        platform::blip(platform::Blip::choose);
        // a wrong password: type it again
        if (v.phase == GuestView::refused && !std::strcmp(v.why, "password") && join_from_card_)
        {
            char t[160];
            std::snprintf(t, sizeof t, tr(S::kb_title_pw), join_card_.name[0] ? join_card_.name : join_card_.host);
            pending_card_ = join_card_;
            pending_watch_ = join_watch_;
            open_keyboard(Kb::password, t, "", 64, true);
            return;
        }
        // the same ways again (a handed invite's, the bridge too)
        start_join_how(code_, last_extras_, n_last_ways_ ? last_ways_ : nullptr, n_last_ways_);
    }
}

void App::input_settings(std::uint32_t p) noexcept
{
    constexpr int kRows = 11;
    if (p & (pad::kCircle | pad::kOptions))
    {
        save();
        return back();
    }
    if (p & kUp)
        sel_ = (sel_ + kRows - 1) % kRows, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % kRows, platform::blip(platform::Blip::move);
    const bool cross = p & pad::kCross, left = p & kLeftB, right = p & kRight;
    if (!(cross || left || right))
        return;
    switch (sel_)
    {
    case 0: settings_.music = !settings_.music; break;
    case 1: settings_.music_volume = clampi(settings_.music_volume + (left ? -5 : 5), 0, 100); break;
    case 2: settings_.sounds = !settings_.sounds; break;
    case 3: settings_.hints = !settings_.hints; break;
    case 4:
    {
        // Same as this PS5, then each language in turn
        const int n = ui::i18n::count();
        int at = ui::i18n::find(settings_.language); // -1: same as this PS5
        at = (at + 1 + (left ? n : 1)) % (n + 1) - 1;
        std::snprintf(settings_.language, sizeof settings_.language, "%s", at < 0 ? "" : ui::i18n::code(at));
        apply_language();
        break;
    }
    case 5:
        if (cross)
        {
            go(Screen::hubs);
            sel_ = hubs_.selected();
            platform::blip(platform::Blip::choose);
        }
        return;
    case 6:
        if (cross)
        {
            // said in words first: every computer, pairing and Play again pass goes
            confirm_ = Confirm{};
            confirm_.act = Confirm::forget_all;
            confirm_.sel = 1; // Cancel first
            std::snprintf(confirm_.title, sizeof confirm_.title, "%s", tr(S::forget_all_q));
            platform::blip(platform::Blip::choose);
            go(Screen::confirm);
        }
        return;
    case 7:
        if (cross)
            go(Screen::thanks);
        return;
    case 8:
        if (cross)
        {
            welcome_page_ = 0;
            go(Screen::welcome);
        }
        return;
    case 9:
        if (cross)
            go(Screen::help);
        return;
    case 10:
        if (cross)
        {
            pending_ = Pending::none;
            go(Screen::notice);
        }
        return;
    }
    platform::music(settings_.music && !streaming_, settings_.music_volume);
    platform::sounds(settings_.sounds);
    platform::blip(platform::Blip::choose);
    save();
}

// ---- Settings › Rooms hub (#1166) -----------------------------------------------------------
void App::load_hubs() noexcept
{
    char path[160], text[4096];
    std::snprintf(path, sizeof path, "%s/hubs.json", platform::data_dir());
    const long n = platform::read_file(path, text, sizeof text - 1);
    if (n > 0)
    {
        text[n] = 0;
        if (!hubs_.parse(text, static_cast<std::size_t>(n)))
            log("hubs: %s is not readable; the PS5Upload hub only", path);
    }
    // An older way to use one's own hub (one line in hub.txt, then a restart): taken into the list
    // once per address it names, and used. Choosing another hub in Settings afterwards sticks.
    char txt[256];
    std::snprintf(path, sizeof path, "%s/hub.txt", platform::data_dir());
    const long tl = platform::read_file(path, txt, sizeof txt - 1);
    if (tl > 0)
    {
        txt[tl] = 0;
        if (hubs_.take_hub_txt(txt, static_cast<std::size_t>(tl)))
        {
            log("hubs: took hub.txt's hub into the list");
            save_hubs();
        }
    }
    char host[72] = {};
    hubs::host_of(hubs_.current().url, host, sizeof host);
    log("hubs: %d known, using %s", hubs_.count(), host);
}

void App::save_hubs() noexcept
{
    char path[160], text[4096];
    std::snprintf(path, sizeof path, "%s/hubs.json", platform::data_dir());
    const std::size_t n = hubs_.write(text, sizeof text);
    if (!n || !platform::write_file(path, text, n))
        log("hubs: could not save %s", path);
}

void App::apply_hub() noexcept
{
    const char *url = hubs_.current().url;
    rooms_net_->set_hub(url);
    room_.set_hub(url);
    rv_ = rooms_net_->view();
    dirty_ = true;
}

void App::use_hub(int i) noexcept
{
    if (!hubs_.select(i))
        return;
    save_hubs();
    apply_hub();
    std::snprintf(note_, sizeof note_, tr(S::hubs_using), hubs_.name(i));
    note_until_ = net::now_us() + 3000000;
}

void App::input_hubs(std::uint32_t p) noexcept
{
    const int rows = hubs_.count() + 1; // the hubs, then "Add a hub"
    if (p & (pad::kCircle | pad::kOptions))
        return back();
    sel_ = clampi(sel_, 0, rows - 1);
    if (p & kUp)
        sel_ = (sel_ + rows - 1) % rows, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % rows, platform::blip(platform::Blip::move);
    if ((p & pad::kTriangle) && sel_ > 0 && sel_ < hubs_.count())
    {
        // said in words first; the official hub has no △
        confirm_ = Confirm{};
        confirm_.act = Confirm::remove_hub;
        confirm_.hub = sel_;
        confirm_.sel = 1; // Cancel first
        std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::hubs_remove_q), hubs_.name(sel_));
        platform::blip(platform::Blip::choose);
        go(Screen::confirm);
        return;
    }
    if (!(p & pad::kCross))
        return;
    if (sel_ == hubs_.count())
    {
        if (hubs_.count() >= hubs::List::kMax)
        {
            std::snprintf(note_, sizeof note_, "%s", tr(S::hubs_full));
            note_until_ = net::now_us() + 4000000;
            platform::blip(platform::Blip::bad);
            return;
        }
        hub_new_name_[0] = 0;
        platform::blip(platform::Blip::choose);
        open_keyboard(Kb::hub_name, tr(S::kb_title_hub_name), "", hubs::List::kNameMax, false);
        return;
    }
    platform::blip(platform::Blip::choose);
    if (sel_ != hubs_.selected())
        use_hub(sel_);
}

// ---- the frame ----------------------------------------------------------------------------
void App::command(const char *line) noexcept
{
    // `verb addr port code`, split on spaces
    char verb[16] = {}, a[64] = {}, c[16] = {}, num[8] = {};
    char *fields[4] = {verb, a, num, c};
    const std::size_t caps[4] = {sizeof verb, sizeof a, sizeof num, sizeof c};
    int n = 0;
    for (const char *p = line; *p && n < 4;)
    {
        while (*p == ' ')
            ++p;
        if (!*p)
            break;
        std::size_t k = 0;
        while (*p && *p != ' ')
        {
            if (k + 1 < caps[n])
                fields[n][k++] = *p;
            ++p;
        }
        fields[n++][k] = 0;
    }
    const unsigned port = static_cast<unsigned>(std::strtoul(num, nullptr, 10));
    log("app: command %s", verb);
    // a command from the dev file stands for someone who has read the controls
    if (help_landing_ && screen_ == Screen::help)
    {
        help_landing_ = false;
        screen_ = Screen::home;
        depth_ = 0;
    }
    if (!std::strcmp(verb, "exit"))
    {
        save();
        platform::exit_app();
    }
    if (!std::strcmp(verb, "leave"))
        leave_game();
    else if (!std::strcmp(verb, "seat"))
        log("app: seat ask %s", guest_->ask_seat() ? "sent" : "not sent (not watching, or an engine without it)");
    else if (!std::strcmp(verb, "drop"))
        guest_->drop_socket();
    else if (!std::strcmp(verb, "home"))
    {
        stop_host();
        screen_ = Screen::home;
        depth_ = 0;
    }
    else if (!std::strcmp(verb, "pair"))
        host_->pair();
    else if (!std::strcmp(verb, "rooms") || !std::strcmp(verb, "thanks") || !std::strcmp(verb, "notice"))
    {
        // the Join list, Thanks & Support, the notice (dev checks on the console)
        stop_host();
        depth_ = 0;
        screen_ = Screen::home;
        if (!std::strcmp(verb, "rooms"))
            open_rooms();
        else
            go(!std::strcmp(verb, "thanks") ? Screen::thanks : Screen::notice);
    }
    else if (!std::strcmp(verb, "card") && screen_ == Screen::rooms)
    {
        // `card N [watch]`: ✕ on the Join list's Nth room (from 1), as the controller would (the
        // console tests drive a join with no controller)
        JoinItem items[64];
        const int k = join_items(items, 64);
        int want = std::atoi(a), seen = 0;
        for (int i = 0; i < k; ++i)
            if (items[i].kind == JoinItem::card && ++seen == want)
            {
                log("app: card %d: %s", want, items[i].c.name[0] ? items[i].c.name : items[i].c.host);
                choose_card(items[i].c, !std::strcmp(num, "watch"));
                want = -1;
                break;
            }
        if (want >= 0)
            log("app: card %d: no such room (%d listed)", want, seen);
    }
    else if (!std::strcmp(verb, "pick") || !std::strcmp(verb, "pickhost"))
    {
        stop_host();
        depth_ = 0;
        screen_ = Screen::home;
        for_host_ = !std::strcmp(verb, "pickhost");
        go(Screen::pick);
    }
    else if (n >= 3 && (!std::strcmp(verb, "join") || !std::strcmp(verb, "nearby") || !std::strcmp(verb, "host")))
    {
        std::snprintf(addr_, sizeof addr_, "%s", a);
        port_ = static_cast<std::uint16_t>(port);
        engine_name_[0] = 0;
        join_id_[0] = 0;
        target_ = JoinTarget{};
        std::snprintf(target_.addr, sizeof target_.addr, "%s", a);
        target_.port = port_;
        depth_ = 0;
        screen_ = Screen::home;
        if (!std::strcmp(verb, "host"))
        {
            for_host_ = true;
            start_host();
            go(Screen::host);
        }
        else
        {
            for_host_ = false;
            go(Screen::way);
            start_join(!std::strcmp(verb, "join") && n >= 4 ? c : "");
        }
    }
    dirty_ = true;
}

void App::frame(std::uint64_t now, std::uint32_t *ui_px, std::uint32_t *layer) noexcept
{
    beat(Beat::main, 1);
    const platform::Input in = platform::input();
    beat(Beat::main, 2);
    // Back in front after the home screen or the control center: sockets may be gone.
    if (in.in_front && !was_front_)
    {
        guest_->nudge();
        dirty_ = true;
    }
    was_front_ = in.in_front;
    hv_held_ = 0; // the host's talk key, from on_input while in front
    if (in.in_front)
        on_input(in.pressed, in.held, now);
    beat(Beat::main, 3);
    easy_frame(now);
    host_pump(); // ends and starts the host channel's and the helper watch's threads; never waits
    beat(Beat::main, 4);

    // The guest's progress moves the screens.
    const GuestView gv = guest_view();
    if (static_cast<int>(gv.phase) != last_phase_)
    {
        last_phase_ = gv.phase;
        dirty_ = true;
        if (gv.phase == GuestView::joined && screen_ == Screen::joining)
        {
            go(Screen::playing);
            joined_at_ = now;
            // the first join ever on this PS5: what the controller does here (once the PS5's
            // picker is not up: below)
            pad_help_due_ = !settings_.pad_help_seen && !gv.role.viewer();
            auto_given_seen_ = false;
            auto_given_at_ = 0;
        }
        const bool live = gv.phase == GuestView::joined || gv.phase == GuestView::reconnecting;
        if (live && !streaming_)
        {
            streaming_ = true;
            platform::music(false, 0); // silent while streaming
            platform::stream_pad(guest_);
        }
        if (!live && streaming_ && gv.phase != GuestView::connecting)
        {
            streaming_ = false;
            platform::stream_pad(nullptr);
            platform::music(settings_.music, settings_.music_volume);
            if (screen_ == Screen::playing)
            {
                screen_ = Screen::joining; // the result, in plain words
                dirty_ = true;
            }
        }
    }
    // The PS5's "Who's using this controller?" may be up for this player (13.1.13): the Controls
    // sheet never covers it. Open over it, it gives way (owed again when not yet seen); owed, it
    // opens once the picker is done.
    {
        const bool seated = !gv.role.viewer();
        if (pad_help_open_ && !pick::middle_free(seated, gv.picker))
        {
            pad_help_open_ = false;
            pad_help_due_ = !settings_.pad_help_seen;
            dirty_ = true;
        }
        if (pad_help_due_ && screen_ == Screen::playing && gv.phase == GuestView::joined && !ov_open_ && !cp_.open &&
            pick::sheet_may_open(seated, gv.picker, gv.statuses, now - joined_at_))
        {
            pad_help_due_ = false;
            pad_help_open_ = true;
            dirty_ = true;
        }
        if (!streaming_)
            pad_help_due_ = false;
        if (gv.auto_given && gv.plays_as[0] && !auto_given_seen_)
        {
            auto_given_seen_ = true;
            auto_given_at_ = now;
            dirty_ = true;
        }
    }
    if (streaming_)
    {
        const platform::Chords ch = platform::chords();
        if (ch.leave_now)
        {
            // others from this PS5 still play: only this player's place goes (release)
            if (seats_.playing() > 0 && !released_ && guest_->release())
            {
                log("app: leave chord: released (others from this PS5 play on)");
                released_ = true;
                std::snprintf(note_, sizeof note_, "%s", tr(S::released_note));
                note_until_ = now + 5000000;
                ov_note_until_ = note_until_;
            }
            else if (released_)
            {
                // already out while the others play: the chord again would end their game too
                std::snprintf(note_, sizeof note_, "%s", tr(S::released_note));
                note_until_ = now + 5000000;
                ov_note_until_ = note_until_;
            }
            else
            {
                log("app: leave chord");
                leave_game();
            }
        }
        if (ch.ps_sent)
            ps_note_until_ = now + 2500000;
        // The big "To press PS" card (Quick Play): done once the chord was pressed while the
        // picker was theirs, or once they got past the picker after it showed.
        {
            const pick::Pick pk = pick::parse(gv.pick);
            const bool up = !gv.role.viewer() && pick::picker_up(pk);
            bool done = ch.ps_sent && up;
            if (up && !settings_.ps_card_done)
                ps_card_big_ = true;
            else if (ps_card_big_ && !up)
            {
                ps_card_big_ = false;
                done = done || pk == pick::Pick::playing || pk == pick::Pick::user || pk == pick::Pick::waiting_user;
            }
            if (done && !settings_.ps_card_done)
            {
                settings_.ps_card_done = true;
                save();
                dirty_ = true;
            }
        }
        // TOUCHPAD + △: chat over the game (again, or ○: back to the game)
        if (ch.chat && screen_ == Screen::playing)
        {
            if (cp_.open)
                chat_close();
            else if (need_notice(static_cast<int>(notice::Need::chat), Pending::chat))
                chat_open(false);
        }
        // TOUCHPAD + L1: the mic on / off
        if (ch.mic_toggle && screen_ == Screen::playing)
            mic_switch(!mic_on_, true);
        // TOUCHPAD + □ (or OPTIONS + TOUCHPAD, then △): the Room menu (docs/ROOMS.md)
        if (ch.room_menu && screen_ == Screen::playing)
        {
            if (cp_.open)
                chat_close();
            pad_help_open_ = false;
            ov_open_ = !ov_open_;
            // the host's ready check waiting for this player: "I'm ready" first
            ov_sel_ = ready_pending(guest_view().room) ? kOvReady : 0;
            ov_leave_until_ = 0;
            if (ov_open_)
            {
                guest_->chat_read();
                platform::blip(platform::Blip::choose);
            }
            dirty_ = true;
        }
        // Hold TOUCHPAD + R1: talking. With the mic off, the talk key turns it on for as long as
        // it is held (and off again after).
        if (ch.talk && !talk_held_ && !mic_on_ && screen_ == Screen::playing)
            talk_turned_on_ = mic_switch(true, false);
        if (!ch.talk && talk_held_ && talk_turned_on_)
        {
            talk_turned_on_ = false;
            mic_switch(false, false);
        }
        talk_held_ = ch.talk;
        // The host moved this PS5 between a seat and watching, or a viewer's picture paused or
        // came back: said in words for a few seconds (draw_playing_layer).
        if (gv.role.rev != role_rev_seen_)
        {
            role_rev_seen_ = gv.role.rev;
            role_note_until_ = now + 8000000;
            dirty_ = true;
            platform::blip(platform::Blip::choose);
            log("app: role now %s (note %d)", gv.role.viewer() ? "viewer" : "player", static_cast<int>(gv.role.note));
        }
        // a viewer's mic is theirs only while the host lets them talk
        if (gv.role.viewer() && !gv.role.talk && mic_on_)
            mic_on_ = false;
        overlay_frame(now);
    }
    else
    {
        ov_open_ = false;
        if (cp_.open && !cp_.host)
            cp_.open = false;
        talk_turned_on_ = false;
        notice_sent_ = false;
        role_rev_seen_ = gv.role.rev;
        role_note_until_ = 0;
        if (mic_on_)
        {
            mic_on_ = false; // off on every join (the design's 7A.2)
            mixer_.clear();
        }
        // (the host's own voice on the TV has the mic then: host_voice_frame)
        if (!hv_on_)
        {
            platform::ptt_on_create(false);
            voice::Allow off;
            platform::voice_allow(off);
        }
    }
    beat(Beat::main, 5);
    seats_frame(now);
    beat(Beat::main, 6);
    // The game gets "nothing pressed" while the Room menu or any other screen is up - and
    // nothing at all from a viewer, whose controller is the app's own menu's for as long as they
    // watch (the guest's send_pad refuses it as well, guest.cpp).
    platform::pad_to_menu(streaming_ && (ov_open_ || pad_help_open_ || (cp_.open && !cp_.host) ||
                                         screen_ != Screen::playing || gv.role.viewer()));
    // The resume token kept on disk (back after the host restarts or the app closes).
    if (gv.phase == GuestView::joined && gv.token[0])
    {
        const std::uint32_t mark = static_cast<std::uint32_t>(gv.token[0]) << 24 | static_cast<std::uint32_t>(gv.token[1]) << 16 |
                                   static_cast<std::uint32_t>(std::strlen(gv.token));
        // Written again every minute while in: "Back to game" is offered for 5 minutes after the
        // time saved, and the token stays the same for the whole game.
        if (mark != resume_saved_ || now - resume_saved_at_ > 60000000)
        {
            resume_saved_ = mark;
            resume_saved_at_ = now;
            save_resume(gv);
        }
    }
    else if (resume_saved_ && (gv.phase == GuestView::ended || gv.phase == GuestView::refused))
    {
        resume_saved_ = 0;
        clear_resume();
        resume_ = Resume{};
    }
    // The password the room asked for: the keyboard comes up by itself.
    if (gv.phase == GuestView::password && screen_ == Screen::joining && static_cast<int>(gv.phase) == last_phase_ &&
        !password_asked_)
    {
        password_asked_ = true;
        char t[160];
        std::snprintf(t, sizeof t, tr(S::kb_title_pw), engine_name_[0] ? engine_name_ : gv.host);
        open_keyboard(Kb::password, t, "", 64, true);
    }
    if (gv.phase != GuestView::password)
        password_asked_ = false;
    beat(Beat::main, 7);
    // The Join list's network side: while the list (or its sheets) are up, and on the home
    // screen for "<friend>'s room is open" at the hub's pace and "N public rooms open now" (at
    // most once a minute: RoomsNet::count_due).
    if (!fake_.on)
    {
        const bool rooms_screen = screen_ == Screen::rooms || screen_ == Screen::details || screen_ == Screen::filter ||
                                  (screen_ == Screen::keyboard && kb_for_ == Kb::game);
        int nl = 0;
        const char *lob[8], *names[8];
        for (const auto &f : friends_.list)
            if (f.addr[0] && f.lobby[0] && nl < 8)
                lob[nl] = f.lobby, names[nl++] = f.name;
        const bool home = screen_ == Screen::home && !streaming_;
        const bool want = rooms_screen || home || finding_ != 0;
        rooms_net_->set_home(home);
        if (want && !rooms_net_->running())
            rooms_net_->start();
        else if (!want && rooms_net_->running())
            rooms_net_->stop(); // says so only: a request in progress is not waited for
        rooms_net_->pump();
        if (want)
            rooms_net_->set_friends(lob, names, nl);
        if (rooms_net_->rev() != rv_rev_)
        {
            rv_rev_ = rooms_net_->rev();
            rv_ = rooms_net_->view();
            dirty_ = true;
        }
        if (finding_ && rv_.find_done && rv_.find_seq == finding_)
            found_code();
    }
    else
        rv_ = fake_.rooms;
    // Keep the console awake while playing or hosting (every 10 s).
    const bool hosting_screen = screen_ == Screen::host || screen_ == Screen::host_start || screen_ == Screen::assign ||
                                screen_ == Screen::host_chat;
    if ((streaming_ || hosting_screen) && now - last_tick_ >= 10000000)
    {
        last_tick_ = now;
        platform::power_tick();
    }
    const CompanionView hv = hosting_screen ? host_view() : CompanionView{};
    if (hosting_screen && (hv.doc.rev != last_doc_rev_ || hv.phase == CompanionView::pairing))
    {
        last_doc_rev_ = hv.doc.rev;
        dirty_ = true;
    }
    // the room's chat as the host's engine has it (My room's Chat row and the Chat screen)
    if (hosting_screen && !fake_.on && host_->chat_rev() != host_chat_rev_)
    {
        host_chat_rev_ = host_->chat_rev();
        host_->chat_copy(host_chat_);
        if (screen_ == Screen::host_chat)
            host_->chat_read(); // read while it shows (bumps the rev: copied again next frame)
        dirty_ = true;
    }
    // From Home's Host: once the room is known to be closed, "Host a room" opens by itself (once
    // per visit; ○ there is the host screen, as before).
    if (screen_ == Screen::host && hs_auto_ && hv.phase == CompanionView::paired && !fake_.on)
    {
        hs_auto_ = false;
        if (hv.doc.can_host && !hv.doc.together_open && owner_here(hv.doc))
            open_host_start();
    }
    else if (screen_ == Screen::home)
        hs_auto_ = false;
    if (!fake_.on)
    {
        host_start_frame(hv);
        assign_frame(hv);
    }
    // The host's own room voice on the TV (room_overlay.cpp).
    host_voice_frame(hosting_screen, hv, now);
    // Animated or live screens redraw a few times a second; the rest only when something changed.
    const bool live_screen = screen_ == Screen::joining || screen_ == Screen::playing || hosting_screen ||
                             screen_ == Screen::pick || screen_ == Screen::rooms || screen_ == Screen::keyboard;
    if (!dirty_ && !(live_screen && now - last_draw_ > 250000))
        return;
    bool show_ui = true;
    int top = 0, bottom = 0;
    beat(Beat::main, 8);
    draw(ui_px, layer, now, &show_ui, &top, &bottom);
    beat(Beat::main, 9);
    last_draw_ = now;
    dirty_ = false;
    if (screen_ == Screen::playing)
        platform::overlay(layer, top, bottom);
    if (show_ui)
        platform::present(ui_px);
}

// ---- drawing ------------------------------------------------------------------------------
void App::draw(std::uint32_t *ui_px, std::uint32_t *layer, std::uint64_t now, bool *show_ui, int *top,
               int *bottom) noexcept
{
    Canvas c(ui_px);
    *show_ui = true;
    switch (screen_)
    {
    case Screen::home: draw_home(c); break;
    case Screen::pick: draw_pick(c); break;
    case Screen::way: draw_way(c); break;
    case Screen::code: draw_code(c); break;
    case Screen::address: draw_address(c); break;
    case Screen::joining: draw_joining(c, guest_view()); break;
    case Screen::host: draw_host(c, host_view()); break;
    case Screen::settings: draw_settings(c); break;
    case Screen::hubs: draw_hubs(c); break;
    case Screen::rooms: draw_rooms(c); break;
    case Screen::details: draw_details(c); break;
    case Screen::filter: draw_filter(c); break;
    case Screen::keyboard: draw_keyboard(c); break;
    case Screen::notice: draw_notice(c); break;
    case Screen::thanks: draw_thanks(c); break;
    case Screen::welcome: draw_welcome(c); break;
    case Screen::help: draw_help(c); break;
    case Screen::terms: draw_terms(c); break;
    case Screen::confirm: draw_confirm(c); break;
    case Screen::menu: draw_menu(c); break;
    case Screen::host_start: draw_host_start(c); break;
    case Screen::assign: draw_assign(c); break;
    case Screen::host_chat:
        draw_frame(c, nullptr);
        draw_chat_panel(c, false);
        break;
    case Screen::playing:
    {
        const GuestView v = guest_view();
        Canvas l(layer);
        *bottom = draw_playing_layer(l, v, now, top);
        const bool picture = fake_.on ? fake_.picture : platform::video_showing();
        if (picture)
            *show_ui = false;
        else
            draw_playing_ui(c, v);
        break;
    }
    }
    if (note_until_ && now < note_until_ && screen_ != Screen::playing)
    {
        const int tw = Canvas::text_width(Font::body, note_);
        if (tw <= 1600)
        {
            const int w = tw + 60;
            c.round_rect((ui::kW - w) / 2, 900, w, 64, 32, col::panel_hi);
            c.text_center(Font::body, ui::kW / 2, 908, note_, col::text);
        }
        else
        {
            // A longer one (what an internet invite needs) wraps, the box growing upwards.
            const int lines = tw / 1300 + 1, lh = ui::font_height(Font::body) + 6;
            const int h = lines * lh + 28;
            c.round_rect((ui::kW - 1560) / 2, 964 - h, 1560, h, 32, col::panel_hi);
            c.text_wrap(Font::body, (ui::kW - 1500) / 2, 964 - h + 14, 1500, note_, col::text);
        }
    }
}

void App::draw_frame(Canvas &c, const char *title) noexcept
{
    c.copy_from(bg_);
    if (title)
        c.text(Font::title, kLeft, kTop, title, col::text, ui::kW - 2 * kLeft);
}

void App::draw_hints(Canvas &c, const int *glyphs, const S *labels, int n, int y) noexcept
{
    int x = kLeft;
    for (int i = 0; i < n; ++i)
    {
        x += c.button(static_cast<Canvas::Glyph>(glyphs[i]), x, y, 44) + 12;
        x += c.text(Font::small, x, y + 22 - ui::font_height(Font::small) / 2, tr(labels[i]), col::muted) + 44;
    }
}

void App::draw_row(Canvas &c, int x, int y, int w, int h, bool sel, const char *title, const char *sub,
                   const char *value, int reserve) noexcept
{
    c.round_rect(x, y, w, h, 18, sel ? col::panel_hi : col::panel, sel ? 245 : 200);
    if (sel)
        c.round_frame(x, y, w, h, 18, 3, col::accent);
    const int th = ui::font_height(Font::body);
    const int ty = sub && *sub ? y + h / 2 - th + 6 : y + (h - th) / 2;
    const int vw = value ? Canvas::text_width(Font::body, value) : 0;
    // A right-to-left language mirrors the row: the value on the left, the words on the right.
    const bool rtl = ui::i18n::right_to_left();
    const int side = (vw ? vw + 40 : 0) + reserve;
    const int box = w - 64 - side;
    const int tx = rtl && side ? x + 32 + side : x + 32;
    c.text(Font::body, tx, ty, title, col::text, box);
    if (sub && *sub)
        c.text(Font::small, tx, y + h / 2 + 8, sub, col::muted, box);
    if (value)
        c.text(Font::body, rtl ? x + 32 : x + w - 32 - vw, y + (h - th) / 2, value, sel ? col::accent : col::muted);
}

void App::draw_home(Canvas &c) noexcept
{
    draw_frame(c, nullptr);
    // Right: the phone code (the waiting room), else the logo (easy.cpp).
    draw_easy_qr(c);
    c.text(Font::big, kLeft, 120, tr(S::app_name), col::text);
    c.text(Font::body, kLeft + 4, 220, tr(S::tagline), col::muted, 1060);
    EasyRow easy[kEasyRows];
    const int ne = easy_rows(easy, kEasyRows);
    {
        const auto key_of = [&](int i, char *out, std::size_t cap) { home_key(easy, ne, i, out, cap); };
        bool lost = false;
        sel_ = stay::keep_row(kept_, static_cast<int>(Screen::home), sel_, ne + kHomeN, key_of, &lost);
        stay::mark_row(kept_, static_cast<int>(Screen::home), sel_, ne + kHomeN, key_of);
        if (lost)
            kept_lost_us_ = net::now_us();
    }
    // More rows: a little tighter.
    const int top = ne ? 290 : 310, step = ne ? 98 : 116, h = ne ? 88 : 100;
    for (int i = 0; i < ne; ++i)
        draw_easy_row(c, kLeft, top + i * step, 1060, h, sel_ == i, easy[i]);
    // indexed by HomeRow
    const S titles[] = {S::home_join, S::home_host, S::home_settings, S::home_thanks, S::home_exit};
    const S subs[] = {S::home_join_sub, S::home_host_sub, S::home_settings_sub, S::home_thanks_sub, S::app_name};
    // Under "Join a room": how many public rooms are open now, when there are some.
    char open[120];
    rooms::open_line(open, sizeof open, rv_.open_now, tr(S::home_open_one), tr(S::home_open_many));
    for (int i = 0; i < kHomeN; ++i)
    {
        const HomeRow row = kHomeRows[i];
        const int k = static_cast<int>(row);
        draw_row(c, kLeft, top + (ne + i) * step, 1060, h, sel_ == ne + i, tr(titles[k]),
                 row == HomeRow::join && open[0] ? open : row != HomeRow::exit ? tr(subs[k]) : nullptr);
    }
    // the footer: which PS5Upload this PS5 knows, the helper, the version
    {
        char foot[200];
        const Host *recent[1];
        const bool known = settings_.recent(recent, 1) > 0;
        int nf = 0;
        pthread_mutex_lock(&disc_lock_);
        nf = fake_.on ? fake_.found : n_found_;
        char first[65] = {};
        if (nf)
            std::snprintf(first, sizeof first, "%s", fake_.on ? fake_.answers[0].info.name : found_[0].info.name);
        pthread_mutex_unlock(&disc_lock_);
        int o = 0;
        if (nf && first[0])
            o = std::snprintf(foot, sizeof foot, tr(S::foot_engine), first);
        else if (known && recent[0]->name[0])
            o = std::snprintf(foot, sizeof foot, tr(S::foot_engine), recent[0]->name);
        else
            o = std::snprintf(foot, sizeof foot, "%s", tr(S::foot_looking));
        std::snprintf(foot + o, sizeof foot - static_cast<std::size_t>(o), " · %s", version_);
        c.text(Font::small, kLeft, 960 - 40, foot, col::muted, 1100);
    }
    const bool again = room_paused_ || (fake_.on ? fake_.room.expired : room_.view().expired);
    const int g[] = {G_CROSS, G_OPTIONS, G_TRIANGLE};
    const S l[] = {S::hint_choose, S::hint_settings, S::hint_phone};
    draw_hints(c, g, l, again ? 3 : 2);
}

void App::draw_pick(Canvas &c) noexcept
{
    draw_frame(c, tr(for_host_ ? S::pick_title_host : S::pick_title_guest));
    PickItem items[20];
    net::Answer found[8];
    int nf;
    bool done;
    pthread_mutex_lock(&disc_lock_);
    nf = fake_.on ? fake_.found : n_found_;
    std::memcpy(found, fake_.on ? fake_.answers : found_, sizeof(net::Answer) * static_cast<std::size_t>(nf > 8 ? 8 : nf));
    done = disc_done_once_ || fake_.on;
    pthread_mutex_unlock(&disc_lock_);
    const int n = pick_items(found, nf, settings_, items, 20);
    {
        const auto key_of = [&](int i, char *out, std::size_t cap) { pick_key(items[i], out, cap); };
        bool lost = false;
        sel_ = stay::keep_row(kept_, static_cast<int>(Screen::pick), sel_, n, key_of, &lost);
        stay::mark_row(kept_, static_cast<int>(Screen::pick), sel_, n, key_of);
        if (lost)
            kept_lost_us_ = net::now_us();
    }
    int y = kContent;
    // At most 6 rows fit; keep the selected one in view.
    const int first = sel_ > 5 ? sel_ - 5 : 0;
    for (int i = first; i < n && i < first + 6; ++i)
    {
        const PickItem &it = items[i];
        char sub[128];
        if (it.kind == PickItem::type)
            draw_row(c, kLeft, y, 1200, 104, sel_ == i, tr(S::pick_type), tr(S::pick_type_sub));
        else
        {
            std::snprintf(sub, sizeof sub, "%s:%u · %s", it.addr, static_cast<unsigned>(it.port),
                          tr(it.kind != PickItem::found ? S::pick_used : it.tailnet ? S::pick_tailnet : S::pick_found));
            draw_row(c, kLeft, y, 1200, 104, sel_ == i, it.name, sub);
        }
        y += 120;
    }
    if (nf == 0)
        c.text_wrap(Font::small, kLeft, y + 20, 1200, tr(done ? S::pick_none : S::pick_looking), col::muted);
    const int g[] = {G_CROSS, G_CIRCLE, G_SQUARE, G_TRIANGLE};
    const S l[] = {S::hint_choose, S::hint_back, S::hint_refresh, S::hint_forget};
    draw_hints(c, g, l, items[sel_].kind == PickItem::used ? 4 : 3);
}

void App::draw_way(Canvas &c) noexcept
{
    char t[160];
    std::snprintf(t, sizeof t, tr(S::way_title), engine_name_[0] ? engine_name_ : addr_);
    draw_frame(c, t);
    draw_row(c, kLeft, kContent, 1100, 116, sel_ == 0, tr(S::way_code), tr(S::way_code_sub));
    draw_row(c, kLeft, kContent + 140, 1100, 116, sel_ == 1, tr(S::way_nearby), tr(S::way_nearby_sub));
    const int g[] = {G_CROSS, G_CIRCLE};
    const S l[] = {S::hint_choose, S::hint_back};
    draw_hints(c, g, l, 2);
}

void App::draw_code(Canvas &c) noexcept
{
    draw_frame(c, tr(S::code_title));
    c.text(Font::small, kLeft, kTop + 70, tr(finding_ ? S::code_finding : S::code_help), finding_ ? col::text : col::muted);
    // the six boxes: ABC-DEF
    const int bw = 104, bh = 136, gap = 18;
    int x = kLeft;
    const std::size_t len = std::strlen(code_);
    for (int i = 0; i < proto::kCodeLen; ++i)
    {
        if (i == 3)
        {
            c.fill(x + 6, 240 + bh / 2 - 4, 36, 8, col::muted);
            x += 48;
        }
        const bool cur = static_cast<std::size_t>(i) == len;
        c.round_rect(x, 240, bw, bh, 16, col::panel, 230);
        c.round_frame(x, 240, bw, bh, 16, 3, cur ? col::accent : col::panel_hi);
        if (static_cast<std::size_t>(i) < len)
        {
            const char ch[2] = {code_[i], 0};
            c.text_center(Font::big, x + bw / 2, 240 + (bh - ui::font_height(Font::big)) / 2, ch, col::text);
        }
        x += bw + gap;
    }
    // the keyboard: 4 rows of 8, then Join
    const int kw = 112, kh = 92, kg = 14, ky = 440;
    for (int i = 0; i < 32; ++i)
    {
        const int kx = kLeft + (i % 8) * (kw + kg), yy = ky + (i / 8) * (kh + kg);
        const bool sel = sel_ == i;
        c.round_rect(kx, yy, kw, kh, 14, sel ? col::accent : col::panel, sel ? 255 : 220);
        if (i < 31)
        {
            const char ch[2] = {proto::kCodeAlphabet[i], 0};
            c.text_center(Font::title, kx + kw / 2, yy + (kh - ui::font_height(Font::title)) / 2, ch,
                          sel ? col::on_accent : col::text);
        }
        else
            c.text_center(Font::body, kx + kw / 2, yy + (kh - ui::font_height(Font::body)) / 2, "←",
                          sel ? col::on_accent : col::text);
    }
    const bool full = len == static_cast<std::size_t>(proto::kCodeLen);
    const int jy = ky + 4 * (kh + kg), jw = 8 * kw + 7 * kg;
    c.round_rect(kLeft, jy, jw, kh, 14, sel_ == 32 ? col::accent : full ? col::accent_dim : col::panel,
                 full || sel_ == 32 ? 255 : 160);
    c.text_center(Font::title, kLeft + jw / 2, jy + (kh - ui::font_height(Font::title)) / 2,
                  tr(code_watch_ ? S::vw_watch : S::code_join), sel_ == 32 ? col::on_accent : full ? col::text : col::muted);
    // "Watch only" (△): beside the boxes, on or off
    {
        char wl[120];
        std::snprintf(wl, sizeof wl, "%s: %s", tr(S::code_watch), tr(code_watch_ ? S::on : S::off));
        const int wx = kLeft + jw + 60;
        const int bw2 = c.button(Canvas::Glyph::triangle, wx, 240 + bh / 2 - 22, 44);
        c.text(Font::body, wx + bw2 + 14, 240 + bh / 2 - ui::font_height(Font::body) / 2, wl,
               code_watch_ ? col::text : col::muted, 1840 - wx - bw2 - 14);
    }
    const int g[] = {G_CROSS, G_SQUARE, G_TRIANGLE, G_CIRCLE};
    const S l[] = {S::hint_type, S::hint_delete, S::code_watch, S::hint_back};
    draw_hints(c, g, l, 4);
}

void App::draw_address(Canvas &c) noexcept
{
    draw_frame(c, tr(S::addr_title));
    c.text(Font::small, kLeft, kTop + 70, tr(S::addr_help), col::muted);
    c.round_rect(kLeft, 240, 900, 110, 16, col::panel, 230);
    c.round_frame(kLeft, 240, 900, 110, 16, 3, col::accent);
    char shown[40];
    std::snprintf(shown, sizeof shown, "%s_", typed_);
    c.text(Font::big, kLeft + 30, 240 + (110 - ui::font_height(Font::big)) / 2, shown, col::text);
    const int kw = 180, kh = 92, kg = 16, ky = 400;
    for (int i = 0; i < kPadKeys; ++i)
    {
        int kx, yy, w = kw;
        const char *label;
        if (i < 12)
        {
            kx = kLeft + (i % 3) * (kw + kg);
            yy = ky + (i / 3) * (kh + kg);
            label = kPad[i];
        }
        else
        {
            w = (3 * kw + 2 * kg - kg) / 2;
            kx = kLeft + (i - 12) * (w + kg);
            yy = ky + 4 * (kh + kg);
            label = i == 12 ? "←" : tr(S::addr_ok);
        }
        const bool sel = sel_ == i;
        c.round_rect(kx, yy, w, kh, 14, sel ? col::accent : col::panel, sel ? 255 : 220);
        c.text_center(Font::title, kx + w / 2, yy + (kh - ui::font_height(Font::title)) / 2, label,
                      sel ? col::on_accent : col::text);
    }
    const int g[] = {G_CROSS, G_SQUARE, G_TRIANGLE, G_CIRCLE};
    const S l[] = {S::hint_type, S::hint_delete, S::hint_ok, S::hint_back};
    draw_hints(c, g, l, 4);
}

const char *App::guest_message(const GuestView &v, char *buf, std::size_t cap) const noexcept
{
    struct Why
    {
        const char *why;
        S s;
    };
    static const Why refused[] = {
        {"key", S::why_key},           {"code", S::why_key},              {"expired", S::why_expired},       {"full", S::why_full},
        {"denied", S::why_denied},     {"no_answer", S::why_no_answer},   {"closed", S::why_closed},
        {"not_playing", S::why_not_playing}, {"old_helper", S::why_old_helper},
        {"unreachable", S::why_unreachable_ps5}, {"slow_down", S::why_slow_down},
        {"seat_taken", S::why_seat_taken}, {"hello", S::why_hello},
        {"friend", S::why_friend},     {"password", S::why_password_plain}, {"locked_out", S::why_locked_out},
        {"locked", S::why_locked},     {"host_away", S::why_host_away},     {"not_listed", S::why_not_listed},
        {"old", S::why_old},           {"no", S::why_denied},      {"watch_old", S::vw_why_old},
        {"already_asking", S::why_already_asking}, {"busy", S::fail_busy}, {"address", S::why_address},
    };
    static const Why ended[] = {
        {"left", S::end_left},           {"kicked", S::end_kicked},     {"closed", S::end_closed},
        {"replaced", S::end_replaced},   {"host_stopped", S::end_host_stopped}, {"lost", S::end_lost},
        {"seat_taken", S::end_seat_taken},
    };
    // the host's name, its address, or (neither known) plain words: never ":0"
    const char *engine = engine_name_[0] ? engine_name_ : v.engine[0] ? v.engine : tr(S::host_friend);
    switch (v.phase)
    {
    case GuestView::idle:
    case GuestView::connecting:
        std::snprintf(buf, cap, tr(S::st_connecting), engine);
        return buf;
    case GuestView::asking: return tr(v.asked_watch ? S::vw_asking : S::st_asking);
    case GuestView::waiting: return tr(S::st_waiting);
    case GuestView::joined: return tr(S::st_picture);
    case GuestView::reconnecting: return tr(S::st_reconnecting);
    case GuestView::refused:
        if (!std::strcmp(v.why, "password") && v.tries_left >= 0)
        {
            std::snprintf(buf, cap, tr(S::why_password), v.tries_left);
            return buf;
        }
        // asked to watch: the room takes no viewers, or every place to watch is taken
        if (!std::strcmp(v.why, "no_viewers"))
            return tr(S::vw_why_none);
        if (v.asked_watch && !std::strcmp(v.why, "full"))
            return tr(S::vw_places_full);
        for (const auto &w : refused)
            if (!std::strcmp(w.why, v.why))
                return tr(w.s);
        std::snprintf(buf, cap, tr(S::why_other), v.why);
        return buf;
    case GuestView::ended:
        if (!std::strcmp(v.why, "removed"))
        {
            std::snprintf(buf, cap, tr(S::end_removed), v.host[0] ? v.host : tr(S::host_friend));
            return buf;
        }
        if (!std::strcmp(v.why, "closed") && v.room.known)
        {
            std::snprintf(buf, cap, tr(S::end_room_closed), v.host[0] ? v.host : tr(S::host_friend));
            return buf;
        }
        for (const auto &w : ended)
            if (!std::strcmp(w.why, v.why))
                return tr(w.s);
        return tr(S::end_lost);
    case GuestView::name_taken:
    case GuestView::password: return "";
    case GuestView::failed:
        if (!std::strncmp(v.why, "rtc_", 4))
        {
            // This app's own way across the internet (docs/ROUTES.md): what went wrong, plainly.
            // A network it can't cross is the one place PS5Upload at home is worth saying.
            const char *r = v.why + 4;
            if (!std::strcmp(r, "no_direct") || !std::strcmp(r, "udp"))
                return tr(S::fail_rtc_direct);
            if (!std::strcmp(r, "hub"))
                return tr(S::fail_rtc_hub);
            if (!std::strcmp(r, "no_room") || !std::strcmp(r, "mismatch"))
                return tr(S::fail_bridge_room);
            if (!std::strcmp(r, "room_full"))
                return tr(S::why_full);
            if (!std::strcmp(r, "too_many_seats"))
                return tr(S::fail_too_many_seats);
            // let in on a knock only, but no way this console reaches directly
            if (!std::strcmp(r, "internet_only"))
                return tr(S::fail_no_way);
            std::snprintf(buf, cap, tr(S::fail_rtc_other), r);
            return buf;
        }
        if (!std::strncmp(v.why, "bridge_", 7))
        {
            // Through this home's PS5Upload (docs/ROUTES.md §6): what went wrong, plainly.
            const char *b = v.why + 7;
            const char *at = v.bridge_at[0] ? v.bridge_at : v.engine;
            if (!std::strcmp(b, "old"))
                std::snprintf(buf, cap, tr(S::fail_bridge_old), at);
            else if (!std::strcmp(b, "unreachable"))
                std::snprintf(buf, cap, tr(S::fail_bridge_reach), at);
            else if (!std::strcmp(b, "hub"))
                return tr(S::fail_bridge_hub);
            else if (!std::strcmp(b, "no_room") || !std::strcmp(b, "mismatch"))
                return tr(S::fail_bridge_room);
            else if (!std::strcmp(b, "room_full"))
                return tr(S::why_full);
            else if (!std::strcmp(b, "too_many_seats"))
                return tr(S::fail_too_many_seats);
            else if (!std::strcmp(b, "no_direct"))
                return tr(S::fail_bridge_direct);
            else if (!std::strcmp(b, "busy"))
                return tr(S::fail_busy);
            else
                std::snprintf(buf, cap, tr(S::fail_bridge_other), b);
            return buf;
        }
        if (!std::strcmp(v.why, "busy"))
            return tr(S::fail_busy);
        if (!std::strcmp(v.why, "old_engine"))
            return tr(S::fail_old_engine);
        if (!std::strcmp(v.why, "closed"))
            return tr(S::fail_closed);
        // No address at all (a room with no way from here): never "PS5Upload at :0".
        if (!v.engine[0] || v.engine[0] == ':')
            return tr(S::fail_no_way);
        std::snprintf(buf, cap, tr(S::fail_unreachable), v.engine);
        return buf;
    }
    return "";
}

void App::draw_joining(Canvas &c, const GuestView &v) noexcept
{
    draw_frame(c, nullptr);
    c.image(logo_, 1480, 330, 140);
    char buf[640]; // a message in UTF-8 with an address in it
    const char *msg = guest_message(v, buf, sizeof buf);
    const bool over = v.phase == GuestView::refused || v.phase == GuestView::ended || v.phase == GuestView::failed;
    const bool good_end = v.phase == GuestView::ended && !std::strcmp(v.why, "left");
    if (v.phase == GuestView::name_taken)
    {
        char t[200], j[120];
        std::snprintf(t, sizeof t, tr(S::name_taken_title), join_name_[0] ? join_name_ : platform::user_name());
        c.text_wrap(Font::title, kLeft, 330, 1300, t, col::text);
        std::snprintf(j, sizeof j, tr(S::name_join_as), v.suggest);
        draw_row(c, kLeft, 470, 900, 100, true, j, nullptr);
        const int g[] = {G_CROSS, G_SQUARE, G_CIRCLE};
        const S l[] = {S::hint_join, S::name_pick, S::hint_back};
        draw_hints(c, g, l, 3);
        return;
    }
    if (v.phase == GuestView::password)
    {
        c.text_wrap(Font::title, kLeft, 380, 1300, tr(S::pw_needed), col::text);
        const int g[] = {G_CROSS, G_CIRCLE};
        const S l[] = {S::hint_type, S::hint_back};
        draw_hints(c, g, l, 2);
        return;
    }
    if (!over)
    {
        // a turning ring while waiting
        const float t = static_cast<float>(net::now_us() % 1200000) / 1200000.0f;
        c.ring(kLeft + 40, 420, 36, 8, col::accent, t, 0.3f);
        c.text_wrap(Font::title, kLeft + 110, 392, 1150, msg, col::text);
        if (v.phase == GuestView::asking)
            c.text(Font::body, kLeft + 110, 470, tr(S::st_asking_sub), col::muted);
        // Players on this PS5: one tile per signed-in controller (nobody plays beside a viewer)
        if (!v.asked_watch)
            draw_seats_strip(c, 640);
        // the real round trip on the join's way, before a seat is taken (the design's 6.4)
        if (v.route_rtt_ms >= 0 && (v.phase == GuestView::asking || v.phase == GuestView::waiting))
        {
            char ln[160];
            std::snprintf(ln, sizeof ln, tr(S::st_your_conn), route_ui::tier_text(v.tier), v.route_rtt_ms);
            const int bw = draw_bars(c, kLeft + 110, 540, rooms::bars_for_ms(v.route_rtt_ms), false);
            c.text(Font::body, kLeft + 110 + bw + 16, 538, ln, col::text);
        }
    }
    else
    {
        c.circle(kLeft + 40, 420, 36, good_end ? col::good : col::warn);
        c.text_center(Font::title, kLeft + 40, 420 - ui::font_height(Font::title) / 2, good_end ? "✓" : "!", col::bg);
        c.text_wrap(Font::title, kLeft + 110, 392, 1150, msg, col::text);
    }
    if (over)
    {
        const bool closed = v.phase == GuestView::ended && (!std::strcmp(v.why, "closed") || !std::strcmp(v.why, "removed"));
        const int g[] = {G_CROSS, G_SQUARE, G_CIRCLE};
        const S l[] = {closed || good_end ? S::hint_play_again : S::hint_retry, S::hint_home, S::hint_back};
        draw_hints(c, g, l, 3);
    }
    else
    {
        const int g[] = {G_CIRCLE};
        const S l[] = {S::hint_back};
        draw_hints(c, g, l, 1);
    }
}

const char *App::role_note(const GuestView &v, char *buf, std::size_t cap) const noexcept
{
    const role::State &r = v.role;
    // paused: said for as long as it lasts (it comes back by itself, or when the host says)
    if (r.viewer() && r.paused)
        return tr(!std::strcmp(r.why, "host") ? S::vw_paused_host : S::vw_paused_players);
    if (!role_note_until_ || net::now_us() >= role_note_until_)
        return "";
    switch (r.note)
    {
    case role::Note::seated:
        std::snprintf(buf, cap, tr(S::vw_seated), r.player);
        return buf;
    case role::Note::watching: return tr(S::vw_unseated);
    case role::Note::resumed: return tr(S::vw_resumed);
    case role::Note::paused_players:
    case role::Note::paused_host:
    case role::Note::none: break;
    }
    return "";
}

void App::draw_playing_ui(Canvas &c, const GuestView &v) noexcept
{
    // No picture (yet): the same words the overlay has, on the app's own background.
    draw_frame(c, nullptr);
    char buf[256];
    if (v.role.viewer())
    {
        // Watching. A paused picture is said calmly, with nothing turning: nothing is wrong and
        // nothing is asked of the person.
        char nb[256];
        const char *note = role_note(v, nb, sizeof nb);
        const bool paused = v.role.paused && v.phase != GuestView::reconnecting;
        const char *msg = v.phase == GuestView::reconnecting ? tr(S::st_reconnecting)
                          : paused || note[0]                ? note
                                                             : tr(S::st_picture);
        if (!paused)
        {
            const float t = static_cast<float>(net::now_us() % 1200000) / 1200000.0f;
            c.ring(kLeft + 40, 420, 36, 8, col::accent, t, 0.3f);
        }
        const int tx = paused ? kLeft : kLeft + 110;
        int y = 392 + c.text_wrap(Font::title, tx, 392, 1500, msg, col::text) + 24;
        std::snprintf(buf, sizeof buf, tr(S::vw_joined), v.host[0] ? v.host : tr(S::st_your_friend));
        c.text(Font::body, tx, y, buf, col::muted, 1500);
        c.text(Font::small, kLeft, 900, tr(S::vw_hint_menu), col::muted);
        c.text(Font::small, kLeft, 940, tr(S::play_hint_leave), col::muted);
        return;
    }
    const char *msg = v.phase == GuestView::reconnecting ? tr(S::st_reconnecting) : tr(S::st_picture);
    const float t = static_cast<float>(net::now_us() % 1200000) / 1200000.0f;
    c.ring(kLeft + 40, 420, 36, 8, col::accent, t, 0.3f);
    c.text(Font::title, kLeft + 110, 392, msg, col::text);
    std::snprintf(buf, sizeof buf, tr(S::st_joined), v.player, v.host[0] ? v.host : tr(S::st_your_friend));
    c.text(Font::body, kLeft + 110, 470, buf, col::muted);
    if (!std::strcmp(v.codec_warning, "hevc") || !std::strcmp(v.codec_warning, "main10"))
        c.text_wrap(Font::body, kLeft + 110, 540, 1300,
                    tr(!std::strcmp(v.codec_warning, "hevc") ? S::play_codec_hevc : S::play_codec_main10), col::warn);
    c.text(Font::small, kLeft, 900, tr(S::play_hint_ps), col::muted);
    c.text(Font::small, kLeft, 940, tr(S::play_hint_leave), col::muted);
}

int App::draw_playing_layer(Canvas &l, const GuestView &v, std::uint64_t now, int *top) noexcept
{
    // Only the two bands are cleared and drawn: the rest of the layer is never read (all of it
    // while the Room menu is open).
    constexpr int kTopBand = 170, kBottomBand = 280;
    const platform::Chords ch = fake_.on ? platform::Chords{fake_.ps, fake_.leave, false, false, false, false}
                                         : platform::chords_peek();
    // A card in the middle of the picture: the whole layer is drawn on (as for the Room menu).
    // Never while the PS5's picker may be up there (13.1.13).
    const bool middle_free = pick::middle_free(!v.role.viewer(), v.picker);
    const bool card = !ov_open_ && !cp_.open && middle_free && (pad_help_open_ || ps_card_now(v));
    if (ov_open_ || card || cp_.open)
        std::memset(l.pixels(), 0, sizeof(std::uint32_t) * ui::kW * ui::kH);
    else
    {
        std::memset(l.pixels(), 0, sizeof(std::uint32_t) * ui::kW * kTopBand);
        std::memset(l.pixels() + ui::kW * (ui::kH - kBottomBand), 0, sizeof(std::uint32_t) * ui::kW * kBottomBand);
    }
    *top = 0;
    int bottom = 0;
    // Top: what the person should know now.
    char buf[256];
    const char *banner = nullptr;
    std::uint32_t tone = col::panel;
    char role_buf[256];
    const char *role_words = role_note(v, role_buf, sizeof role_buf);
    // Quick Play (13.1.12): where this player is in choosing who they are on the PS5's picker.
    // "picking" without a free guest to name says it at the bottom (the PS reminder) instead.
    const pick::Pick pk = v.role.viewer() ? pick::Pick::none : pick::parse(v.pick);
    char pick_buf[256];
    const char *pick_words = pk == pick::Pick::picking && !v.free_guest[0]
                                 ? nullptr
                                 : pick::guest_line(pk, v.queue_pos, v.free_guest, pick_buf, sizeof pick_buf);
    // The PS5's picker may be up (13.1.13): never the host's profile, said before anything else.
    const pick::Warn warn = pick::picker_warn(!v.role.viewer(), v.picker, v.guard_blocked);
    char warn_buf[768]; // Japanese: 554 bytes as drawn (tools/i18n.py), and a 47-byte name
    const char *warn_words = pick::warn_line(warn, v.guard_host[0] ? v.guard_host : v.host_user, warn_buf, sizeof warn_buf);
    if (v.phase == GuestView::reconnecting)
        banner = tr(S::st_reconnecting), tone = col::accent_dim;
    else if (warn_words)
        banner = warn_words, tone = warn == pick::Warn::blocked ? col::bad : col::accent_dim;
    else if (ov_note_until_ && now < ov_note_until_ && note_[0] && !ov_open_ && !cp_.open)
        banner = note_; // the mic switched, a line refused: said over the game for a moment
    else if (role_words[0])
        // a seat given or taken, a viewer's picture paused or back
        banner = role_words, tone = col::accent_dim;
    else if (now < ps_note_until_)
        banner = tr(S::play_ps_sent);
    else if (pick_words)
        banner = pick_words, tone = col::accent_dim;
    else if (v.wait_profile && !v.role.viewer() && pk == pick::Pick::none)
        // let in with no controller until the host chooses who they play as: a calm wait
        banner = tr(S::play_wait_profile), tone = col::accent_dim;
    else if (v.move_first)
    {
        if (v.host_user[0])
            std::snprintf(buf, sizeof buf, tr(S::play_move_first), v.host_user), banner = buf;
        else
            banner = tr(S::play_move_first_plain);
        tone = col::accent_dim;
    }
    else if (v.took_host)
        banner = tr(S::play_took_host);
    else if (auto_given_at_ && now - auto_given_at_ < 8000000 && v.plays_as[0] && !v.role.viewer())
    {
        // the engine gave this player a free user by itself: no picker, just who they are
        std::snprintf(buf, sizeof buf, tr(S::play_plays_as), v.plays_as);
        banner = buf, tone = col::accent_dim;
    }
    else if (joined_at_ && now - joined_at_ < 6000000)
    {
        if (v.role.viewer())
            std::snprintf(buf, sizeof buf, tr(S::vw_joined), v.host[0] ? v.host : tr(S::st_your_friend));
        else if (v.plays_as[0])
            std::snprintf(buf, sizeof buf, tr(S::play_plays_as), v.plays_as);
        else
            std::snprintf(buf, sizeof buf, tr(S::st_joined), v.player, v.host[0] ? v.host : tr(S::st_your_friend));
        banner = buf;
    }
    if (banner)
    {
        const int tw = ui::Canvas::text_width(Font::body, banner);
        int w = tw + 64;
        if (w > ui::kW - 80)
            w = ui::kW - 80; // a long sentence in some languages: cut at the screen, never past it
        const int x = (ui::kW - w) / 2;
        // The picker's words are never cut: on two lines (small letters when even two are not
        // enough), still inside the top band, above the PS5's picker row.
        const bool wrap = warn_words && banner == warn_words && tw > w - 64;
        const Font wf = wrap && tw > 2 * (w - 64) * 9 / 10 ? Font::small : Font::body;
        const int h = wrap ? 2 * ui::font_height(wf) + 6 + 24 : 64;
        // the layer holds straight alpha: draw the panel's pixels with alpha, then the text on it
        for (int y = 28; y < 28 + h; ++y)
            for (int xx = x; xx < x + w; ++xx)
                l.pixels()[y * ui::kW + xx] = (tone & 0xffffffu) | (220u << 24);
        if (wrap)
            l.text_wrap(wf, x + 32, 28 + 12, w - 64, banner, col::text);
        else
            l.text(Font::body, x + 32, 28 + (64 - ui::font_height(Font::body)) / 2, banner, col::text, w - 64);
        *top = kTopBand;
    }
    // Top right: the way to the host and how good it is (docs/ROUTES.md).
    if (route_ui::draw_chip(l, v, now, joined_at_))
        *top = kTopBand;
    // Bottom: the controls hint (first seconds), or the hold ring while a chord is held. While the
    // PS5's picker is theirs (after the big card was done once): how to press PS, with the buttons.
    const bool hold = ch.ps > 0 || ch.leave > 0;
    const bool hints = settings_.hints && joined_at_ && now - joined_at_ < 10000000;
    const pick::Card pc = pick::ps_card_clear(pick::ps_card(pk, !v.role.viewer(), settings_.ps_card_done, false), middle_free);
    if (pc.line && !hold && !ov_open_)
    {
        const int y0 = ui::kH - 150, h = 96;
        const int tw = ui::Canvas::text_width(Font::body, tr(S::gp_picking));
        int w = 44 + 200 + 40 + 220 + 40 + tw + 44;
        if (w > ui::kW - 80)
            w = ui::kW - 80;
        const int x = (ui::kW - w) / 2;
        for (int y = y0; y < y0 + h; ++y)
            for (int xx = x; xx < x + w; ++xx)
                l.pixels()[y * ui::kW + xx] = (col::accent_dim & 0xffffffu) | (225u << 24);
        int bx = x + 32;
        bx += l.button(ui::Canvas::Glyph::options, bx, y0 + 24, 48) + 10;
        bx += l.text(Font::body, bx, y0 + (h - ui::font_height(Font::body)) / 2, "+", col::text) + 10;
        bx += l.button(ui::Canvas::Glyph::touchpad, bx, y0 + 24, 48) + 24;
        l.text(Font::body, bx, y0 + (h - ui::font_height(Font::body)) / 2, tr(S::gp_picking), col::text, x + w - bx - 24);
        bottom = kBottomBand;
    }
    else if (hold || hints)
    {
        const int y0 = ui::kH - 170;
        // (watching: the controller is the app's menu's, there is no PS button to send)
        const bool watching = v.role.viewer();
        const char *line1 = hold ? tr(ch.leave > 0 ? S::play_hold_leave : S::play_hold_ps)
                                 : tr(watching ? S::vw_hint_menu : S::play_hint_ps);
        const char *line2 = hold ? nullptr : tr(S::play_hint_leave);
        const char *line3 = hold || watching ? nullptr : tr(S::play_hint_room);
        const int w = 1100;
        const int x = (ui::kW - w) / 2;
        for (int y = y0; y < y0 + (hold ? 96 : 130); ++y)
            for (int xx = x; xx < x + w; ++xx)
                l.pixels()[y * ui::kW + xx] = (col::panel & 0xffffffu) | (215u << 24);
        if (hold)
        {
            const float p = ch.leave > 0 ? ch.leave : ch.ps;
            l.ring(x + 56, y0 + 48, 30, 8, col::panel_hi);
            l.ring(x + 56, y0 + 48, 30, 8, ch.leave > 0 ? col::bad : col::accent, 0, p);
            // make the ring's pixels opaque in the layer
            for (int y = y0 + 14; y < y0 + 84; ++y)
                for (int xx = x + 22; xx < x + 92; ++xx)
                    l.pixels()[y * ui::kW + xx] |= 0xff000000u;
            l.text(Font::body, x + 110, y0 + (96 - ui::font_height(Font::body)) / 2, line1, col::text);
        }
        else
        {
            l.text(Font::small, x + 30, y0 + 10, line1, col::text);
            l.text(Font::small, x + 30, y0 + 50, line2, col::text);
            if (line3)
                l.text(Font::small, x + 30, y0 + 90, line3, col::text);
        }
        bottom = kBottomBand;
    }
    // The room: who is talking, unread chat, the mic; the Room menu; chat lines over the game.
    const int ov = draw_overlay(l, v, now);
    if (card)
    {
        draw_pad_cards(l, v);
        *top = ui::kH;
    }
    if (ov >= ui::kH)
        *top = ui::kH;
    else if (ov > *top)
        *top = ov < kTopBand ? kTopBand : ov;
    if (!bottom)
        bottom = draw_chat_lines(l, v, now);
    // Chat over the game (TOUCHPAD + △): the whole layer
    if (cp_.open && !cp_.host)
    {
        draw_chat_panel(l, true);
        *top = ui::kH;
    }
    return bottom;
}

// The big "To press PS on your friend's PS5" card is up: seated, the PS5's picker is theirs, and
// it was never done on this PS5; not while the picker may be up in the middle (13.1.13).
bool App::ps_card_now(const GuestView &v) const noexcept
{
    const bool seated = !v.role.viewer();
    return streaming_ || fake_.on
               ? pick::ps_card_clear(pick::ps_card(pick::parse(v.pick), seated, settings_.ps_card_done, false),
                                     pick::middle_free(seated, v.picker))
                     .big
               : false;
}

// The cards in the middle of the picture (Controller help, 13.1.12): "Your controller here" with
// every held chord, or the big "To press PS" card while the PS5's picker is theirs. Straight
// alpha: the panel's pixels with alpha, the buttons and words drawn on it.
void App::draw_pad_cards(Canvas &l, const GuestView &v) noexcept
{
    auto panel = [&](int x, int y, int w, int h) {
        for (int yy = y; yy < y + h; ++yy)
            for (int xx = x; xx < x + w; ++xx)
                l.pixels()[yy * ui::kW + xx] = (col::bg & 0xffffffu) | (240u << 24);
        for (int xx = x; xx < x + w; ++xx)
            for (int t = 0; t < 4; ++t)
                l.pixels()[(y + t) * ui::kW + xx] = (col::accent & 0xffffffu) | (255u << 24);
    };
    auto chord = [&](int x, int y, int size, bool leave) {
        if (leave)
        {
            x += l.button(Canvas::Glyph::l1, x, y, size) + 8;
            x += l.text(Font::body, x, y + size / 2 - ui::font_height(Font::body) / 2, "+", col::text) + 8;
            x += l.button(Canvas::Glyph::r1, x, y, size) + 8;
            x += l.text(Font::body, x, y + size / 2 - ui::font_height(Font::body) / 2, "+", col::text) + 8;
        }
        x += l.button(Canvas::Glyph::options, x, y, size) + 8;
        x += l.text(Font::body, x, y + size / 2 - ui::font_height(Font::body) / 2, "+", col::text) + 8;
        return x + l.button(Canvas::Glyph::touchpad, x, y, size);
    };
    const int w = 1240, x = (ui::kW - w) / 2;
    if (pad_help_open_)
    {
        // The controls (the same cheat sheet the app opens with): TOUCHPAD + one button each
        const int y = 110, h = 860, cw = 1600, cx = (ui::kW - cw) / 2;
        panel(cx, y, cw, h);
        l.text(Font::title, cx + 48, y + 30, tr(S::help_title), col::text, cw - 96);
        draw_controls(l, cx + 48, y + 120, cw - 96);
        const int gx = cx + 48, gy = y + h - 70;
        const int bw = l.button(Canvas::Glyph::cross, gx, gy, 44);
        l.text(Font::body, gx + bw + 12, gy + 22 - ui::font_height(Font::body) / 2, tr(S::card_got_it), col::text);
        return;
    }
    (void)v;
    // "To press PS on your friend's PS5: hold OPTIONS + TOUCHPAD. Then choose Quick Play."
    const int y = 250, h = 520;
    panel(x, y, w, h);
    int yy = y + 40;
    yy += l.text_wrap(Font::title, x + 48, yy, w - 96, tr(S::card_ps), col::text, 3) + 36;
    const int size = 88;
    // the buttons, big and in the middle
    const int cw = Canvas::text_width(Font::small, "OPTIONS") + Canvas::text_width(Font::small, "TOUCHPAD") + size + 120;
    chord(x + (w - cw) / 2, yy, size, false);
    yy += size + 36;
    l.text_wrap(Font::body, x + 48, yy, w - 96, tr(S::card_ps_then), col::text, 2);
    const int gx = x + 48, gy = y + h - 74;
    const int bw = l.button(Canvas::Glyph::cross, gx, gy, 44);
    l.text(Font::body, gx + bw + 12, gy + 22 - ui::font_height(Font::body) / 2, tr(S::card_got_it), col::text);
}

void App::draw_settings(Canvas &c) noexcept
{
    draw_frame(c, tr(S::set_title));
    char vol[16];
    std::snprintf(vol, sizeof vol, "%d%%", settings_.music_volume);
    const char *lang = ui::i18n::find(settings_.language) < 0 ? tr(S::lang_auto) : ui::i18n::name(language_);
    constexpr int kRows = 11;
    const char *labels[kRows] = {tr(S::set_music),  tr(S::set_volume), tr(S::set_sounds), tr(S::set_hints),
                                 tr(S::set_language), tr(S::set_hub),  tr(S::set_forget), tr(S::set_thanks),
                                 tr(S::set_how),    tr(S::help_title), tr(S::set_rules)};
    const char *values[kRows] = {tr(settings_.music ? S::on : S::off), vol, tr(settings_.sounds ? S::on : S::off),
                                 tr(settings_.hints ? S::on : S::off), lang, hubs_.name(hubs_.selected()),
                                 nullptr, nullptr, nullptr, nullptr, nullptr};
    for (int i = 0; i < kRows; ++i)
        draw_row(c, kLeft, kContent - 40 + i * 70, 1100, 62, sel_ == i, labels[i], nullptr, values[i]);
    // About, on the right
    const int ax = 1320, aw = 520;
    int y = kContent;
    c.text(Font::body, ax, y, tr(S::set_about), col::text);
    y += 50;
    char buf[96];
    std::snprintf(buf, sizeof buf, tr(S::about_version), version_);
    c.text(Font::small, ax, y, buf, col::muted);
    y += 46;
    y += c.text_wrap(Font::small, ax, y, aw, tr(S::about_music), col::muted, 4) + 10;
    y += c.text_wrap(Font::small, ax, y, aw, tr(S::about_credits), col::muted, 4) + 10;
    y += c.text_wrap(Font::small, ax, y, aw, tr(S::about_license), col::muted, 4) + 10;
    c.text_wrap(Font::small, ax, y, aw, tr(S::about_terms), col::muted, 4);
    const int g[] = {G_CROSS, G_CIRCLE};
    const S l[] = {S::hint_change, S::hint_back};
    draw_hints(c, g, l, 2);
}
void App::draw_hubs(Canvas &c) noexcept
{
    draw_frame(c, tr(S::hubs_title));
    const int n = hubs_.count();
    sel_ = clampi(sel_, 0, n);
    char addr[160];
    for (int i = 0; i < n; ++i)
    {
        hubs::shown_address(hubs_.at(i).url, addr, sizeof addr);
        draw_row(c, kLeft, kContent - 40 + i * 84, 1100, 76, sel_ == i, hubs_.name(i), addr,
                 i == hubs_.selected() ? tr(S::hubs_in_use) : nullptr);
    }
    draw_row(c, kLeft, kContent - 40 + n * 84, 1100, 76, sel_ == n, tr(S::hubs_add),
             n >= hubs::List::kMax ? tr(S::hubs_full) : nullptr, nullptr);
    // What a hub is, on the right
    const int ax = 1320, aw = 520;
    int y = kContent;
    y += c.text_wrap(Font::small, ax, y, aw, tr(S::hubs_intro), col::muted, 4) + 20;
    c.text_wrap(Font::small, ax, y, aw, tr(S::hubs_trust), col::muted, 4);
    const bool removable = sel_ > 0 && sel_ < n;
    const int g[] = {G_CROSS, G_TRIANGLE, G_CIRCLE};
    const S l[] = {S::hint_choose, S::hint_remove, S::hint_back};
    if (removable)
        draw_hints(c, g, l, 3);
    else
    {
        const int g2[] = {G_CROSS, G_CIRCLE};
        const S l2[] = {S::hint_choose, S::hint_back};
        draw_hints(c, g2, l2, 2);
    }
}
} // namespace play
