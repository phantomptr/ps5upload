// PS5Upload Play - easy join on the home screen (docs/EASY_JOIN.md): games on this network with
// one press, "Play again" with a remembered host, and the waiting room's QR code for the phone.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include "../../third_party/qrcodegen/qrcodegen.h"
#include "../ui/i18n.hpp"
#include "log.hpp"
#include "platform.hpp"
#include "route_pick.hpp"

#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <unistd.h>

namespace play
{
namespace
{
using ui::Canvas;
using ui::Font;
using ui::S;
using ui::tr;
namespace col = ui::color;

constexpr std::uint64_t kInviteKeepUs = 5ull * 60 * 1000000; // a pushed invite waits this long

bool same_target(const char *a, std::uint16_t ap, const char *b, std::uint16_t bp) noexcept
{
    return ap == bp && !std::strcmp(a, b);
}
} // namespace

void App::easy_init() noexcept
{
    char path[160], text[6144]; // friends.txt: 8 hosts, each with its last internet invite
    std::snprintf(path, sizeof path, "%s/friends.txt", platform::data_dir());
    const long n = platform::read_file(path, text, sizeof text - 1);
    if (n > 0)
        friends_.parse(text, static_cast<std::size_t>(n));
    // The hub in use (Settings › Rooms hub, #1166; an older hub.txt was taken into the list).
    const char *hub = hubs_.selected() ? hubs_.current().url : "";
    char secret[160];
    std::snprintf(secret, sizeof secret, "%s/room.txt", platform::data_dir());
    const Friend *known[Friends::kMax];
    log("easy: %d remembered hosts; the waiting room on %s", friends_.recent(known, Friends::kMax),
        hub[0] ? hub : "the public hub");
    room_.init(secret, hub[0] ? hub : nullptr);
    log("easy: waiting room %s", room_.room()[0] ? "ready to open" : "not available");
}

void App::save_friends() noexcept
{
    char path[160], text[6144];
    std::snprintf(path, sizeof path, "%s/friends.txt", platform::data_dir());
    const std::size_t n = friends_.write(text, sizeof text);
    if (!platform::write_file(path, text, n))
        log("friends: could not save %s", path);
}

JoinExtras App::default_extras() const noexcept
{
    JoinExtras x;
    x.remember = true;
    // The hub this app's own internet way signals through: the waiting room's (docs/ROUTES.md).
    std::snprintf(x.hub, sizeof x.hub, "%s", room_.url());
    // The waiting room, so the host's PS5Upload can send an invite here later.
    std::snprintf(x.inbox_room, sizeof x.inbox_room, "%s", room_.room());
    std::snprintf(x.inbox_hub, sizeof x.inbox_hub, "%s", room_.hub_host());
    return x;
}

bool App::own_ps5upload(char *addr, std::size_t cap, std::uint16_t *port, char *name, std::size_t name_cap) noexcept
{
    pthread_mutex_lock(&disc_lock_);
    const bool ok = fake_.on ? own_engine(fake_.answers, fake_.found, addr, cap, port, name, name_cap)
                             : own_engine(found_, n_found_, addr, cap, port, name, name_cap);
    pthread_mutex_unlock(&disc_lock_);
    return ok;
}

void App::start_join_how(const char *code, const JoinExtras &x, const route::Candidate *handed,
                         int n_handed) noexcept
{
    // The last join's thread may still be inside a dial (4 s, and 4 more for the upgrade). It is
    // told to stop and this join starts once it has (easy_frame): the screen never waits for it,
    // and the one Guest is never set up for a new join under a thread still using it.
    guest_->leave();
    if (guest_->running())
    {
        JoinWait w; // built aside: `code`, `x` and `handed` may be the last wait's own
        w.on = true;
        std::snprintf(w.code, sizeof w.code, "%s", code);
        w.x = x;
        w.handed = handed != nullptr;
        w.n = n_handed < route::Selector::kMax ? n_handed : route::Selector::kMax;
        for (int i = 0; i < w.n; ++i)
            w.ways[i] = handed[i];
        w.since = net::now_us();
        join_wait_ = w;
        last_phase_ = -1;
        dirty_ = true;
        if (screen_ != Screen::joining)
            go(Screen::joining);
        log("app: the last join is still stopping; this one starts when it has");
        return;
    }
    join_wait_.on = false;
    char code_copy[8];
    std::snprintf(code_copy, sizeof code_copy, "%s", code);
    std::snprintf(code_, sizeof code_, "%s", code_copy);
    // Only across the internet (this app's own way, or through this home's PS5Upload): start()'s
    // address is not the host's computer, so it is not remembered as one, and discovery has
    // nothing to add.
    const bool bridge_only = n_handed > 0 && route::through_hub(handed[0].way);
    if (!bridge_only)
        remember_current();
    guest_->join(); // its thread has ended (not running): returns at once
    guest_->set_extras(x);
    last_extras_ = x;
    friend_saved_ = link_saved_ = false;
    if (handed != last_ways_)
    {
        n_last_ways_ = n_handed < route::Selector::kMax ? n_handed : route::Selector::kMax;
        for (int i = 0; i < n_last_ways_; ++i)
            last_ways_[i] = handed[i];
    }
    constexpr int kMax = route::Selector::kMax;
    route::Candidate ways[kMax];
    int n_ways = 0;
    // A handed join's own address first (it keeps its socket's path).
    for (int i = 0; i < n_handed && n_ways < kMax; ++i)
        if (!route::through_hub(handed[i].way))
            ways[n_ways++] = handed[i];
    if (!bridge_only)
    {
        // Every address discovery found for this engine is a way to it (docs/ROUTES.md): the best
        // is checked at connect, the rest kept as backups. The picked address keeps its path.
        route::Candidate found[kMax];
        // A join that carries a friend pass, an invite's key, a resume token or a room's
        // password goes only to the engine it was made for: discovery's answers are plain UDP
        // that anything on the network can send, so one is taken as a way only by the engine id
        // remembered with the pass, never by its name alone. Without an id the join keeps to the
        // address it was handed.
        const bool carries = x.again[0] || x.invite[0] || x.bridge_invite[0] || x.resume[0] || x.password[0];
        pthread_mutex_lock(&disc_lock_);
        const int nf = route_candidates(found_, n_found_, engine_name_, join_id_, handed ? nullptr : addr_, port_, found,
                                        kMax, carries);
        pthread_mutex_unlock(&disc_lock_);
        for (int i = 0; i < nf && n_ways < kMax; ++i)
        {
            bool dup = false;
            for (int k = 0; k < n_ways; ++k)
                dup = dup || (ways[k].port == found[i].port && !std::strcmp(ways[k].addr, found[i].addr));
            if (dup)
                continue;
            if (!handed && same_target(found[i].addr, found[i].port, addr_, port_))
                std::snprintf(found[i].path, sizeof found[i].path, "%s", x.path);
            ways[n_ways++] = found[i];
        }
    }
    // The ways across the internet last, this app's own before the bridge: used only when nothing
    // direct answers (docs/ROUTES.md §6).
    bool bridge = false, own_way = false;
    for (int i = 0; i < n_handed; ++i)
        if (route::through_hub(handed[i].way))
        {
            if (n_ways == kMax)
                --n_ways; // the last discovered way makes room
            ways[n_ways++] = handed[i];
            bridge = bridge || handed[i].way == route::Way::bridge;
            own_way = own_way || handed[i].way == route::Way::rtc;
        }
    guest_->set_routes(ways, n_ways);
    // the name the host sees ("Pick another name" changes it for this join), and this PS5's tag
    if (!last_extras_.device[0])
        std::snprintf(last_extras_.device, sizeof last_extras_.device, "%s", device_);
    guest_->set_extras(last_extras_);
    if (!guest_->start(addr_, port_, code_, join_name_[0] ? join_name_ : platform::user_name(), version_) &&
        !n_ways && (!addr_[0] || !port_))
    {
        // Nowhere to go from this console (Guest::start refuses it): said plainly, no join screen.
        std::snprintf(note_, sizeof note_, "%s", tr(S::fail_no_way));
        note_until_ = net::now_us() + 6000000;
        platform::blip(platform::Blip::bad);
        log("app: no way to this game from this console");
        return;
    }
    last_phase_ = -1;
    if (screen_ != Screen::joining)
        go(Screen::joining);
    log("app: joining %s:%u (%s; %d way(s)%s%s)", addr_, static_cast<unsigned>(port_),
        code_[0]    ? "code"
        : x.invite[0] ? "invite"
        : x.again[0]  ? "again"
        : x.via[0]    ? x.via // a room from a list: "rooms", "friends", "group" or "nearby"
                      : "nearby",
        n_ways,
        bridge_only ? ", only over the internet" : own_way ? ", over the internet from this PS5 if nothing direct answers" : "",
        bridge ? ", this home's PS5Upload as the last" : "");
}

void App::join_invite(const invite::Invite &inv) noexcept
{
    // The hub its link names (#1166): the one in use, or one in the list (the person added it),
    // is used as it is; any other is never trusted by itself: the person is asked first (this
    // once, save it, or not at all). A room code always goes to the hub in use.
    if (inv.code[0] || !inv.hub[0])
        return join_invite_at(inv, "");
    const int at = hubs_.find_host(inv.hub);
    if (at == hubs_.selected())
        return join_invite_at(inv, "");
    if (at >= 0)
    {
        log("hubs: an invite for a room on another hub in the list");
        return join_invite_at(inv, hubs_.at(at).url);
    }
    char url[128];
    if (!hubs::normalize(inv.hub, url, sizeof url))
        return join_invite_at(inv, ""); // add_link keeps only hosts: not reached
    hub_inv_ = inv;
    confirm_ = Confirm{};
    confirm_.act = Confirm::hub_invite;
    confirm_.sel = 2; // Cancel first
    std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::hub_ask_q), inv.hub);
    platform::blip(platform::Blip::choose);
    log("hubs: an invite names a hub not in the list; asking");
    go(Screen::confirm);
}

void App::join_invite_at(const invite::Invite &inv, const char *hub_url) noexcept
{
    if (inv.code[0])
    {
        // A room code typed on the phone (13.1.13): exactly as the Join list's "Enter a room
        // code" with this code typed and Join pressed: the hub finds the room, then the notice,
        // the password and the knock as for a card. A password from the phone is used once, for
        // that room (choose_card); none or a wrong one, the keyboard asks as it always does.
        for_host_ = false;
        std::snprintf(code_, sizeof code_, "%s", inv.code);
        code_watch_ = false;
        code_hub_ = true;
        finding_ = 0;
        std::snprintf(handed_pw_, sizeof handed_pw_, "%s", inv.password);
        handed_pw_room_[0] = 0; // the room the code finds (found_code)
        if (screen_ != Screen::code)
            go(Screen::code);
        sel_ = 32; // the code screen's Join
        log("app: a room code handed over from the phone%s", inv.password[0] ? " (with a password)" : "");
        start_find();
        return;
    }
    if (inv.lobby[0])
    {
        // A Play Room handed over from the phone: joined as its card in Rooms is (the notice, the
        // password on the keyboard, a knock on its lobby through this home's PS5Upload).
        rooms::Card k;
        k.group = !std::strcmp(inv.via, "friends") ? rooms::Group::friends : rooms::Group::pub;
        std::snprintf(k.room, sizeof k.room, "%s", inv.lobby);
        std::snprintf(k.host, sizeof k.host, "%s", inv.name);
        std::snprintf(k.name, sizeof k.name, "%s", inv.name);
        std::snprintf(k.tag, sizeof k.tag, "%s", inv.tag);
        // The password typed on the phone (13.1.13): knocked with once, no keyboard (choose_card).
        k.pw = inv.pw || inv.password[0];
        std::snprintf(handed_pw_, sizeof handed_pw_, "%s", inv.password);
        std::snprintf(handed_pw_room_, sizeof handed_pw_room_, "%s", inv.password[0] ? inv.lobby : "");
        k.proto = rooms::kProto;
        // the room's hub when it isn't the one in use (join_card knocks there)
        std::snprintf(k.hub, sizeof k.hub, "%s", hub_url ? hub_url : "");
        k.cap_ps5app = true; // the link came from a page that plays rooms with this app
        k.cap_knock = true;
        // "Watch on my PS5": only for a room whose card said it takes viewers (the link's `watch`);
        // how many watch is not in the link, so one free place is assumed and the host's engine
        // says "full" when there is none.
        const bool watch = inv.viewer && inv.watch_ok;
        if (watch)
        {
            k.cap_viewers = true;
            k.v_in = 0;
            k.v_max = 1;
        }
        log("app: a room handed over from the phone%s", watch ? ", to watch" : inv.viewer ? " (to watch, but the link doesn't say the room takes viewers: as a player)" : "");
        choose_card(k, watch);
        return;
    }
    const char *who = inv.name[0] ? inv.name : tr(S::host_friend);
    // An internet invite (room and certificate) is played by this app over the internet when
    // nothing direct answers, and through this home's PS5Upload (the bridge, docs/ROUTES.md §6) if
    // that can't get through.
    char own[64] = {};
    std::uint16_t own_port = 0;
    const bool can_bridge = inv.room[0] && own_ps5upload(own, sizeof own, &own_port);
    if (!inv.n_routes && !inv.room[0])
    {
        // Nothing direct answers, and no internet invite: say what it needs, never fail quietly.
        std::snprintf(note_, sizeof note_, tr(S::inv_unreachable), who);
        note_until_ = net::now_us() + 8000000;
        platform::blip(platform::Blip::bad);
        log("app: an invite this PS5 can't play: no way to the host");
        return;
    }
    route::Candidate ways[route::Selector::kMax];
    const int n = invite_ways(inv, can_bridge ? own : nullptr, own_port, ways, route::Selector::kMax);
    target_ = JoinTarget{};
    JoinExtras x = default_extras();
    if (hub_url && *hub_url)
        std::snprintf(x.hub, sizeof x.hub, "%s", hub_url); // the room is on that hub
    std::snprintf(x.invite, sizeof x.invite, "%s", inv.key);
    // "Watch on my PS5" with an invite: asks to watch (an engine from before viewers seats a
    // player; the guest then leaves and says so, guest.cpp).
    x.viewer = inv.viewer;
    if (inv.n_routes)
    {
        const invite::Route &r = inv.routes[0];
        std::snprintf(addr_, sizeof addr_, "%s", r.dial_addr[0] ? r.dial_addr : r.addr);
        port_ = r.dial_port ? r.dial_port : r.port;
        std::snprintf(target_.addr, sizeof target_.addr, "%s", r.addr);
        target_.port = r.port;
        target_.tailnet = r.tailnet;
        std::snprintf(target_.path, sizeof target_.path, "%s", r.path);
        std::snprintf(x.path, sizeof x.path, "%s", r.path);
    }
    else
    {
        // Over the internet only: start()'s address is this home's PS5Upload, or none. The host as
        // the link names it, so a remembered host keeps this invite for Play again.
        std::snprintf(addr_, sizeof addr_, "%s", can_bridge ? own : "");
        port_ = can_bridge ? own_port : 0;
        std::snprintf(target_.addr, sizeof target_.addr, "%s", inv.home_addr);
        target_.port = inv.home_port;
    }
    std::snprintf(target_.room, sizeof target_.room, "%s", inv.room);
    std::snprintf(target_.fp, sizeof target_.fp, "%s", inv.fp);
    std::snprintf(target_.key, sizeof target_.key, "%s", inv.room[0] ? inv.key : "");
    std::snprintf(engine_name_, sizeof engine_name_, "%s", inv.name);
    join_id_[0] = 0;
    std::snprintf(target_.name, sizeof target_.name, "%s", inv.name);
    depth_ = 0;
    screen_ = Screen::home;
    for_host_ = false;
    start_join_how("", x, ways, n);
}

void App::join_again(const Friend &f) noexcept
{
    // The host's last internet invite, over the internet from here (and through this home's
    // PS5Upload if that can't get through), when the host's own address doesn't answer
    // (docs/ROUTES.md §6).
    char own[64] = {};
    std::uint16_t own_port = 0;
    const bool internet = f.room[0] && f.key[0];
    const bool can_bridge = internet && own_ps5upload(own, sizeof own, &own_port);
    bool direct = true;
    std::snprintf(addr_, sizeof addr_, "%s", f.addr);
    port_ = f.port;
    if (f.tailnet)
    {
        std::uint16_t local = 0;
        char err[32] = {};
        if (helper::forward(f.addr, f.port, &local, err, sizeof err))
        {
            std::snprintf(addr_, sizeof addr_, "%s", "127.0.0.1");
            port_ = local;
        }
        else if (internet)
        {
            direct = false;
            log("app: Tailscale to %s: %s; over the internet instead", f.name[0] ? f.name : f.addr, err);
        }
        else
        {
            std::snprintf(note_, sizeof note_, tr(S::pick_tailnet_fail), f.name[0] ? f.name : f.addr, err);
            note_until_ = net::now_us() + 6000000;
            platform::blip(platform::Blip::bad);
            return;
        }
    }
    route::Candidate ways[route::Selector::kMax];
    const int n = again_ways(f, direct, can_bridge ? own : nullptr, own_port, ways, route::Selector::kMax);
    if (!direct)
    {
        std::snprintf(addr_, sizeof addr_, "%s", can_bridge ? own : "");
        port_ = can_bridge ? own_port : 0;
    }
    std::snprintf(engine_name_, sizeof engine_name_, "%s", f.name);
    std::snprintf(join_id_, sizeof join_id_, "%s", f.id); // the pass is this engine's
    target_ = JoinTarget{};
    std::snprintf(target_.addr, sizeof target_.addr, "%s", f.addr);
    target_.port = f.port;
    target_.tailnet = f.tailnet;
    std::snprintf(target_.path, sizeof target_.path, "%s", f.path);
    std::snprintf(target_.name, sizeof target_.name, "%s", f.name);
    JoinExtras x = default_extras();
    x.remember = false; // it has its pass
    std::snprintf(x.again, sizeof x.again, "%s", f.pass);
    std::snprintf(x.path, sizeof x.path, "%s", f.path);
    // Over the internet the engine takes no pass: the last internet invite's key asks there.
    if (internet)
        std::snprintf(x.bridge_invite, sizeof x.bridge_invite, "%s", f.key);
    for_host_ = false;
    start_join_how("", x, ways, n);
}

void App::home_key(const EasyRow *easy, int ne, int i, char *out, std::size_t cap) noexcept
{
    if (i >= ne)
    {
        std::snprintf(out, cap, "own%d", static_cast<int>(kHomeRows[i - ne]));
        return;
    }
    const EasyRow &r = easy[i];
    std::snprintf(out, cap, "%d|%s|%u|%s", static_cast<int>(r.kind), r.addr, static_cast<unsigned>(r.port),
                  r.kind == EasyRow::room ? r.card.room : "");
}

int App::easy_rows(EasyRow *out, int cap) noexcept
{
    int n = 0;
    const std::uint64_t now = net::now_us();
    // Back to the game this PS5 was in (the host's PS5 restarted, or this app was closed).
    if (resume_.token[0] && !guest_->running() && net::wall_seconds() - resume_.at < 300 && n < cap)
    {
        EasyRow &r = out[n++];
        r = EasyRow{};
        r.kind = EasyRow::resume;
        std::snprintf(r.name, sizeof r.name, "%s", resume_.name[0] ? resume_.name : tr(S::host_friend));
        std::snprintf(r.addr, sizeof r.addr, "%s", resume_.addr);
        r.port = resume_.port;
    }
    // A friend's room is open (Rooms › Your friends' rooms): one press.
    for (int i = 0; i < rv_.n_friends && n < cap; ++i)
    {
        if (rv_.friends[i].locked || rooms::full(rv_.friends[i]))
            continue;
        EasyRow &r = out[n++];
        r = EasyRow{};
        r.kind = EasyRow::room;
        r.card = rv_.friends[i];
        r.card.group = rooms::Group::friends;
        std::snprintf(r.name, sizeof r.name, "%s", r.card.host[0] ? r.card.host : tr(S::host_friend));
    }
    if (has_invite_ && now < invite_until_ && n < cap)
    {
        EasyRow &r = out[n++];
        r = EasyRow{};
        r.kind = EasyRow::invite;
        std::snprintf(r.name, sizeof r.name, "%s", invite_.name[0] ? invite_.name : tr(S::host_friend));
    }
    net::Answer found[8];
    int nf;
    pthread_mutex_lock(&disc_lock_);
    nf = fake_.on ? fake_.found : n_found_;
    std::memcpy(found, fake_.on ? fake_.answers : found_, sizeof(net::Answer) * static_cast<std::size_t>(nf > 8 ? 8 : nf));
    pthread_mutex_unlock(&disc_lock_);
    for (int i = 0; i < nf && n < cap; ++i)
    {
        if (found[i].tailnet || found[i].info.together <= 0)
            continue;
        EasyRow &r = out[n++];
        r = EasyRow{};
        r.kind = EasyRow::nearby;
        net::ip_text(found[i].ip_be, r.addr);
        r.port = found[i].info.port;
        std::snprintf(r.name, sizeof r.name, "%s", found[i].info.name[0] ? found[i].info.name : r.addr);
    }
    const Friend *fr[Friends::kMax];
    const int nfr = friends_.recent(fr, Friends::kMax);
    for (int i = 0; i < nfr && n < cap; ++i)
    {
        bool dup = false;
        for (int k = 0; k < n; ++k)
            dup = dup || (out[k].kind == EasyRow::nearby && same_target(out[k].addr, out[k].port, fr[i]->addr, fr[i]->port));
        if (dup)
            continue;
        EasyRow &r = out[n++];
        r = EasyRow{};
        r.kind = EasyRow::again;
        r.friend_ = fr[i];
        std::snprintf(r.addr, sizeof r.addr, "%s", fr[i]->addr);
        r.port = fr[i]->port;
        std::snprintf(r.name, sizeof r.name, "%s", fr[i]->name[0] ? fr[i]->name : fr[i]->addr);
    }
    return n;
}

bool App::easy_choose(const EasyRow &r) noexcept
{
    platform::blip(platform::Blip::choose);
    switch (r.kind)
    {
    case EasyRow::invite:
        has_invite_ = false;
        join_invite(invite_);
        return true;
    case EasyRow::nearby:
    {
        std::snprintf(addr_, sizeof addr_, "%s", r.addr);
        port_ = r.port;
        std::snprintf(engine_name_, sizeof engine_name_, "%s", r.name);
        join_id_[0] = 0;
        target_ = JoinTarget{};
        std::snprintf(target_.addr, sizeof target_.addr, "%s", r.addr);
        target_.port = r.port;
        std::snprintf(target_.name, sizeof target_.name, "%s", r.name);
        for_host_ = false;
        start_join_how("", default_extras());
        return true;
    }
    case EasyRow::again:
        if (r.friend_)
            join_again(*r.friend_);
        return true;
    case EasyRow::room:
        choose_card(r.card);
        return true;
    case EasyRow::resume:
    {
        std::snprintf(addr_, sizeof addr_, "%s", resume_.addr);
        port_ = resume_.port;
        std::snprintf(engine_name_, sizeof engine_name_, "%s", resume_.name);
        join_id_[0] = 0;
        target_ = JoinTarget{};
        std::snprintf(target_.addr, sizeof target_.addr, "%s", resume_.addr);
        target_.port = resume_.port;
        std::snprintf(target_.name, sizeof target_.name, "%s", resume_.name);
        JoinExtras x = default_extras();
        std::snprintf(x.resume, sizeof x.resume, "%s", resume_.token);
        std::snprintf(x.path, sizeof x.path, "%s", resume_.path);
        // The way that game was played over first (through this home's PS5Upload, the bridge,
        // it is the only one: start()'s address is that PS5Upload, not the host).
        const bool way = resume_.has_way;
        const route::Candidate w = resume_.way;
        resume_ = Resume{};
        for_host_ = false;
        if (way)
        {
            log("app: back to the game the way it was played (%s%s)", route::kind_word(w.kind),
                w.way == route::Way::bridge ? ", through this home's PS5Upload"
                : w.way == route::Way::rtc  ? ", from this PS5"
                                            : "");
            start_join_how("", x, &w, 1);
        }
        else
            start_join_how("", x);
        return true;
    }
    }
    return false;
}

void App::easy_frame(std::uint64_t now) noexcept
{
    if (!fake_.on)
    {
        // A pairing token the companion's thread handed over: kept here, on the main thread.
        take_tokens();
        // A join that waited for the last one's thread to end.
        if (join_wait_.on && !guest_->running())
        {
            const JoinWait w = join_wait_;
            join_wait_.on = false;
            start_join_how(w.code, w.x, w.handed ? w.ways : nullptr, w.n);
        }
        // Discovery while the home screen (or the pick screen) is up. Its thread reads the
        // remembered computers from this list, never the settings themselves.
        {
            const Host *recent[Settings::kHosts];
            const int nr = settings_.recent(recent, Settings::kHosts);
            pthread_mutex_lock(&disc_lock_);
            n_disc_hosts_ = nr;
            for (int i = 0; i < nr; ++i)
                std::snprintf(disc_hosts_[i], sizeof disc_hosts_[i], "%s", recent[i]->addr);
            pthread_mutex_unlock(&disc_lock_);
        }
        disc_.want(screen_ == Screen::home || screen_ == Screen::pick);
        disc_.pump(discovery_main, this); // starts or reaps; never waits for a look in progress
        // The waiting room while the home screen is up (and nothing is being played).
        const bool busy = streaming_ || guest_->running();
        room_.set_busy(busy);
        // An internet invite nothing direct reaches is played from here; this home's PS5Upload is
        // the fallback (docs/ROUTES.md §6).
        char own[64];
        std::uint16_t own_port = 0;
        room_.set_bridge(own_ps5upload(own, sizeof own, &own_port));
        if (screen_ == Screen::home && !busy)
        {
            // Open for its stretch, then offered again with △ (not opened again by itself: the
            // hub keeps a room only while someone may use it).
            if (!room_paused_ && room_.lapsed())
            {
                room_.disarm();
                room_paused_ = true;
                dirty_ = true;
            }
            else if (!room_paused_)
                room_.arm();
        }
        else
        {
            room_.disarm();
            room_paused_ = false;
        }
        const auto rv = room_.view();
        if (rv.state != last_room_state_ || rv.expired != last_room_expired_)
        {
            last_room_state_ = rv.state;
            last_room_expired_ = rv.expired;
            if (rv.expired)
                room_paused_ = true; // shown again with △
            dirty_ = true;
        }
    }
    // An invite handed over.
    invite::Invite inv;
    while (room_.take(inv))
    {
        dirty_ = true;
        const bool calm = screen_ == Screen::home || screen_ == Screen::pick || screen_ == Screen::way ||
                          screen_ == Screen::code || screen_ == Screen::address ||
                          (screen_ == Screen::joining && !guest_->running());
        if (inv.nonce[0] && calm)
        {
            // The phone in front of this TV: go.
            log("app: an invite from the phone");
            join_invite(inv);
            std::memset(inv.password, 0, sizeof inv.password); // join_invite kept what it needs
            continue;
        }
        // A host's push: the person decides (a row on the home screen, for a while).
        invite_ = inv;
        has_invite_ = true;
        invite_until_ = now + kInviteKeepUs;
        // The cursor stays where it is (a ✕ on its way to another row must not take the invite):
        // the note says who asks, and the row is there to choose.
        std::snprintf(note_, sizeof note_, tr(S::inv_got), inv.name[0] ? inv.name : tr(S::host_friend));
        note_until_ = now + 6000000;
        platform::blip(platform::Blip::choose);
    }
    // The host's engine gave a pass ("joined"): keep it for Play again. A pass that stopped
    // working is forgotten.
    const GuestView gv = guest_view();
    // the round trip of this game, kept with the host (a card's "last time N ms"), once a join
    if (gv.phase == GuestView::joined && gv.route_rtt_ms >= 0 && !rtt_saved_ && target_.addr[0] &&
        net::now_us() - joined_at_ > 20000000)
    {
        rtt_saved_ = true;
        if (Friend *f = friends_.find(target_.addr, target_.port))
        {
            f->add_rtt(gv.route_rtt_ms);
            save_friends();
        }
    }
    if (gv.phase != GuestView::joined && gv.phase != GuestView::reconnecting)
        rtt_saved_ = false;
    if (gv.phase == GuestView::joined && gv.friend_pass[0] && !friend_saved_ && target_.addr[0])
    {
        friend_saved_ = true;
        if (Friend *f = friends_.remember(target_.addr, target_.port, target_.tailnet, target_.path,
                                          target_.name[0] ? target_.name : gv.host, gv.friend_pass))
        {
            if (gv.lobby[0])
                std::snprintf(f->lobby, sizeof f->lobby, "%s", gv.lobby);
            save_friends();
            log("app: remembered this host for Play again");
        }
    }
    // Joined with an internet invite: a remembered host keeps it, so Play again can go through
    // this home's PS5Upload while it is open (docs/ROUTES.md §6).
    if (gv.phase == GuestView::joined && target_.room[0] && target_.key[0] && !link_saved_ && target_.addr[0] &&
        (!gv.friend_pass[0] || friend_saved_))
    {
        link_saved_ = true;
        Friend *f = friends_.find(target_.addr, target_.port);
        if (f && Friends::set_link(*f, target_.room, target_.fp, target_.key))
        {
            save_friends();
            log("app: kept this internet invite for Play again");
        }
    }
    // A kept invite that no longer works through the bridge is let go (the pass stays).
    if (gv.phase == GuestView::refused && last_extras_.bridge_invite[0] &&
        (!std::strcmp(gv.why, "key") || !std::strcmp(gv.why, "expired")))
    {
        if (Friend *f = friends_.find(target_.addr, target_.port))
            if (!std::strcmp(f->key, last_extras_.bridge_invite))
            {
                f->room[0] = f->fp[0] = f->key[0] = 0;
                save_friends();
                log("app: the host's internet invite has ended: let it go");
            }
        last_extras_.bridge_invite[0] = 0;
    }
    if (gv.phase == GuestView::refused && !std::strcmp(gv.why, "friend") && last_extras_.again[0])
    {
        for (const auto &f : friends_.list)
            if (f.addr[0] && !std::strcmp(f.pass, last_extras_.again))
            {
                friends_.forget(&f);
                save_friends();
                log("app: the host no longer knows this PS5: forgot its pass");
                break;
            }
        last_extras_.again[0] = 0;
    }
}

void App::draw_easy_qr(Canvas &c) noexcept
{
    const WaitingRoom::View v = fake_.on ? fake_.room : room_.view();
    const int x = 1330, w = 470;
    if (v.state == WaitingRoom::View::ready && v.qr[0])
    {
        static std::uint8_t qr[qrcodegen_BUFFER_LEN_MAX], tmp[qrcodegen_BUFFER_LEN_MAX];
        if (qrcodegen_encodeText(v.qr, tmp, qr, qrcodegen_Ecc_MEDIUM, 1, 20, qrcodegen_Mask_AUTO, true))
        {
            const int size = qrcodegen_getSize(qr);
            const int module = 360 / (size + 4) > 2 ? 360 / (size + 4) : 2;
            // the title may take two lines in some languages: the code goes below it
            const int th = c.text_wrap(Font::body, x, 230, w, tr(S::phone_title), col::text);
            const int qy = 230 + th + 12 > 300 ? 230 + th + 12 : 300;
            c.qr(qr, x, qy, module);
            int y = qy + (size + 4) * module + 16;
            y += c.text_wrap(Font::small, x, y, w, tr(S::phone_text), col::muted);
            // The console code (13.1.13), once the hub has it: typed on the phone instead of the
            // scan, in the largest letters that fit the column.
            if (v.code_show[0])
            {
                y += 18;
                y += c.text_wrap(Font::small, x, y, w, tr(S::phone_code), col::muted) + 4;
                const Font f = Canvas::text_width(Font::huge, v.code_show) <= w ? Font::huge : Font::big;
                c.text(f, x, y, v.code_show, col::text);
            }
            return;
        }
    }
    c.image(logo_, 1480, 330);
    const char *line = v.expired || room_paused_ ? tr(S::phone_again)
                       : v.state == WaitingRoom::View::offline ? tr(S::phone_offline)
                       : v.state == WaitingRoom::View::connecting ? tr(S::phone_wait)
                                                                 : nullptr;
    if (line)
        c.text_wrap(Font::small, x, 860, w, line, col::muted);
}

void App::draw_easy_row(Canvas &c, int x, int y, int w, int h, bool sel, const EasyRow &r) noexcept
{
    char title[160];
    const S t = r.kind == EasyRow::invite   ? S::home_invite
                : r.kind == EasyRow::nearby ? S::home_nearby
                : r.kind == EasyRow::room   ? S::home_room_open
                : r.kind == EasyRow::resume ? S::home_resume
                                            : S::home_again;
    const S s = r.kind == EasyRow::invite   ? S::home_invite_sub
                : r.kind == EasyRow::nearby ? S::home_nearby_sub
                : r.kind == EasyRow::room   ? S::home_room_open_sub
                : r.kind == EasyRow::resume ? S::home_resume_sub
                                            : S::home_again_sub;
    std::snprintf(title, sizeof title, tr(t), r.name);
    draw_row(c, x, y, w, h, sel, title, tr(s));
    c.circle(x + 14, y + h / 2, 7, r.kind == EasyRow::again ? col::accent : col::good);
}
} // namespace play
