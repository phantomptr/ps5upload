// PS5Upload Play - the host's side on the TV (docs/ROOMS.md, the Play Rooms design's 7.3): three
// tabs (L1/R1) - My room (asks, players with pings, the room's settings, the invite), Remote Play
// (this console's readiness, turning it on, a pairing PIN) and This PS5 (keep awake, the old
// switches). Rows are kept by identity (a new ask never moves the cursor onto another row), and
// ending or loosening actions are said in words first and only for the stream's user or the
// console's owner (the scenario audit).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include "../../third_party/qrcodegen/qrcodegen.h"
#include "../core/json.hpp"
#include "../core/notice.hpp"
#include "../ui/i18n.hpp"
#include "assign_list.hpp"
#include "host_menu.hpp"
#include "log.hpp"
#include "pick.hpp"
#include "platform.hpp"
#include "route_ui.hpp"
#include "stay.hpp"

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

enum : int
{
    G_CROSS = static_cast<int>(Canvas::Glyph::cross),
    G_CIRCLE = static_cast<int>(Canvas::Glyph::circle),
    G_SQUARE = static_cast<int>(Canvas::Glyph::square),
    G_TRIANGLE = static_cast<int>(Canvas::Glyph::triangle),
    G_L1R1 = static_cast<int>(Canvas::Glyph::l1r1),
};

int clampi(int v, int lo, int hi) noexcept
{
    return v < lo ? lo : v > hi ? hi : v;
}

const char *src_text(const char *via) noexcept
{
    if (!std::strcmp(via, "rooms"))
        return tr(S::src_rooms);
    if (!std::strcmp(via, "friends"))
        return tr(S::src_friends);
    if (!std::strcmp(via, "nearby"))
        return tr(S::src_nearby);
    if (!std::strcmp(via, "again"))
        return tr(S::src_again);
    if (!std::strcmp(via, "group"))
        return tr(S::src_group);
    return tr(S::src_invite);
}

const char *vis_text(const char *v) noexcept
{
    return tr(!std::strcmp(v, "public") ? S::vis_public : S::vis_private);
}

const char *listed_why(const char *w) noexcept
{
    if (!std::strcmp(w, "internet_off"))
        return tr(S::nl_internet_off);
    if (!std::strcmp(w, "hub"))
        return tr(S::nl_hub);
    if (!std::strcmp(w, "name"))
        return tr(S::nl_name);
    if (!std::strcmp(w, "busy"))
        return tr(S::nl_busy);
    if (!std::strcmp(w, "limit"))
        return tr(S::nl_limit);
    if (!std::strcmp(w, "old_hub"))
        return tr(S::nl_old_hub);
    return w;
}

// What PS5Upload said to giving a user (`assign`), in words; nullptr when it is not one of those.
const char *assign_error(const char *e) noexcept
{
    if (!std::strcmp(e, "signed_out"))
        return tr(S::as_err_signed_out);
    if (!std::strcmp(e, "in_use"))
        return tr(S::as_err_in_use);
    if (!std::strcmp(e, "host_user"))
        return tr(S::as_err_host);
    if (!std::strcmp(e, "host_unknown"))
        return tr(S::as_err_host_unknown);
    return nullptr;
}

// A player's one status line (Quick Play, 13.1.12): where they are in choosing who they are on
// the PS5's picker, or who they play as. False when there is nothing to say.
bool guest_status(const CompanionDoc &d, const CompanionDoc::Guest &g, char *out, std::size_t cap) noexcept
{
    const pick::Pick p = pick::parse(g.pick);
    const char *name = g.name[0] ? g.name : tr(S::host_friend);
    const bool playing = p == pick::Pick::playing;
    const char *user = playing ? g.picked_name : g.user_name;
    // an older PS5Upload (no `pick`): waiting for the host to give a user, as 13.1.11 had it
    const assign::Need old = p == pick::Pick::none ? assign::need(d, g) : assign::Need::none;
    const bool old_wait = old == assign::Need::choose || old == assign::Need::no_free || old == assign::Need::signed_out;
    if (p == pick::Pick::none && old == assign::Need::seating)
    {
        std::snprintf(out, cap, tr(S::as_seating), name);
        return true;
    }
    pick::host_line(p, name, user, playing && g.picked_quick, g.leftover, g.queue_pos, old_wait, out, cap);
    return out[0] != 0;
}

// Some player has a controller the host could take back ("Take back all controllers").
bool any_takeable(const CompanionDoc &d) noexcept
{
    for (int i = 0; i < d.n_guests && i < 4; ++i)
        if (d.guests[i].player != 1 && pick::can_take(pick::parse(d.guests[i].pick)))
            return true;
    return false;
}

const CompanionDoc::Guest *guest_of(const CompanionDoc &d, long long id) noexcept
{
    for (int k = 0; k < d.n_guests; ++k)
        if (d.guests[k].id == id)
            return &d.guests[k];
    return nullptr;
}
} // namespace

bool App::owner_here(const CompanionDoc &d) const noexcept
{
    // The stream's PS5 user or the console's owner may end or loosen the room from this TV; when
    // the engine says neither (older engines), anyone here may, as before.
    const char *me = platform::user_name();
    if (!d.stream_user[0] && !d.console_owner[0])
        return true;
    return (d.stream_user[0] && !std::strcmp(me, d.stream_user)) || (d.console_owner[0] && !std::strcmp(me, d.console_owner));
}

void App::host_action_denied(const CompanionDoc &d) noexcept
{
    std::snprintf(note_, sizeof note_, tr(S::owner_only), d.stream_user[0] ? d.stream_user : d.console_owner);
    note_until_ = net::now_us() + 5000000;
    platform::blip(platform::Blip::bad);
}

void App::open_confirm_remove(const CompanionDoc::Guest &g) noexcept
{
    confirm_ = Confirm{};
    confirm_.act = Confirm::remove;
    confirm_.guest = g.id; // the person, not the seat: someone else may sit there by the time ✕ is pressed
    confirm_.from_rooms = g.from_rooms;
    confirm_.block_room = g.from_rooms; // checked by default for people from Rooms
    std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::rm_title), g.name[0] ? g.name : tr(S::host_friend));
    go(Screen::confirm);
}

void App::open_confirm_remove(const CompanionDoc::Viewer &v) noexcept
{
    confirm_ = Confirm{};
    confirm_.act = Confirm::remove;
    confirm_.guest = v.id; // the person: looked up among the viewers when ✕ is pressed
    confirm_.viewer = true;
    confirm_.from_rooms = v.from_rooms;
    confirm_.block_room = v.from_rooms;
    std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::rm_title), v.name[0] ? v.name : tr(S::host_friend));
    go(Screen::confirm);
}

void App::open_confirm_close(const CompanionDoc &d) noexcept
{
    confirm_ = Confirm{};
    confirm_.act = Confirm::close_room;
    // everyone who leaves with the room: the players, then who watches
    const int total = d.n_guests + d.n_viewers;
    if (!total)
        std::snprintf(confirm_.title, sizeof confirm_.title, "%s", tr(S::close_q_empty));
    else
    {
        char names[400] = {};
        for (int i = 0; i < total; ++i)
        {
            const char *nm = i < d.n_guests ? d.guests[i].name : d.viewers[i - d.n_guests].name;
            if (i)
                std::strncat(names, i + 1 == total ? " & " : ", ", sizeof names - std::strlen(names) - 1);
            std::strncat(names, nm[0] ? nm : tr(S::host_friend), sizeof names - std::strlen(names) - 1);
        }
        std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::close_q), names);
    }
    go(Screen::confirm);
}

void App::fake_confirm_close() noexcept
{
    open_confirm_close(host_view().doc);
    depth_ = 0;
}

int App::host_rows(const CompanionView &v, Row *rows, int cap) const noexcept
{
    int n = 0;
    auto add = [&](Row::Kind k, long long id = 0, int player = 0) {
        if (n < cap)
            rows[n++] = Row{k, id, player};
    };
    if (v.phase == CompanionView::unpaired || v.phase == CompanionView::pairing)
    {
        // A PS5Upload in a container can't take a code (it can't tell which PS5 typed it): no row.
        if (!v.doc.address_hidden)
            add(Row::pair);
        return n;
    }
    if (v.phase != CompanionView::paired)
        return 0;
    const CompanionDoc &d = v.doc;
    const HelperState &hs = helper_view_;
    switch (host_tab_)
    {
    case 0: // My room
        for (int i = 0; i < d.n_asks; ++i)
            add(Row::ask, d.asks[i].id);
        // a viewer asking for a seat: answered like an ask (✕ a seat, □ not now)
        for (int i = 0; i < d.n_viewers; ++i)
            if (host_menu::asks_seat(d.viewers[i]))
                add(Row::seat_ask, d.viewers[i].id);
        if (!d.together_open)
        {
            // "Host a room" starts Remote Play too (a PS5Upload that takes it); a plain open
            // needs the stream running already.
            if (d.can_host)
                add(Row::host_start);
            if (!d.can_host || d.playing)
                add(Row::open);
            // ("Start Remote Play in PS5Upload first" is not true any more where Host a room is)
            if (!d.can_host || d.playing)
                add(Row::tab_hint);
            break;
        }
        for (int i = 0; i < d.n_guests; ++i)
            add(Row::guest, d.guests[i].id, d.guests[i].player);
        // who watches, apart from the players (kept by id, like every row here)
        for (int i = 0; i < d.n_viewers; ++i)
            add(Row::viewer, d.viewers[i].id);
        // the room's chat: read it, quick messages, type (a PS5Upload that sends the log)
        if (d.room.known && d.room.chat_log)
            add(Row::chat_open);
        // the host's own voice on the TV (13.1.13): my mic, how I talk, each person's volume
        if (hv_on_)
        {
            add(Row::hv_mic);
            add(Row::hv_how);
            for (int i = 0; i < hv_talk_.st.n_people; ++i)
                if (!hv_talk_.st.people[i].host && hv_talk_.st.people[i].sid >= 0)
                    add(Row::hv_person, hv_talk_.st.people[i].sid);
        }
        if (d.room.known && d.n_guests)
            add(Row::room_ready);
        if (d.room.known)
        {
            add(Row::room_vis);
            add(Row::room_pw);
            add(Row::sw_max);
            // only where PS5Upload says it has viewers (13.0.8 on)
            if (host_menu::viewers_known(d))
                add(Row::room_viewers);
            add(Row::room_ap_friends);
            if (d.room.password)
                add(Row::room_ap_password);
            add(Row::room_chat);
            add(Row::room_voice);
            add(Row::room_start_muted);
            if (d.n_guests)
                add(Row::room_mute_all);
            if (d.n_viewers)
                add(Row::room_pause_all);
            if (any_takeable(d))
                add(Row::room_take_all);
            add(Row::room_lock);
            if (d.room.n_blocked)
                add(Row::room_blocked);
            add(Row::room_name);
        }
        else
            add(Row::sw_max);
        add(Row::new_code);
        add(Row::close);
        break;
    case 1: // Remote Play
        if (hs.present == 1 && hs.rp_known && (!hs.rp.service_on || (hs.rp.needs_user_permission && !hs.rp.user_on)))
            add(Row::rp_enable);
        if (hs.present == 1)
            add(Row::rp_pin);
        if (!n)
            add(Row::tab_hint);
        break;
    default: // This PS5
        add(Row::sw_block);
        add(Row::sw_seat);
        add(Row::sw_invites);
        add(Row::sw_awake);
        break;
    }
    return n;
}

void App::input_host(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return back();
    const CompanionView v = host_view();
    refresh_helper_view();
    if (p & (pad::kL1 | pad::kR1))
    {
        host_tab_ = (host_tab_ + ((p & pad::kL1) ? 2 : 1)) % 3;
        host_sel_id_ = -1;
        kept_lost_us_ = 0;
        sel_ = 0;
        platform::blip(platform::Blip::move);
        return;
    }
    Row rows[64]; // up to 16 viewers (and their asks for a seat) besides the players and settings
    const int n = host_rows(v, rows, 64);
    if (v.phase == CompanionView::failed && (p & pad::kCross))
    {
        start_host();
        return;
    }
    if (!n)
        return;
    // the row kept by identity: a new ask above doesn't move the cursor onto something else
    bool kept = false;
    for (int i = 0; i < n; ++i)
        if (rows[i].kind == host_sel_kind_ && rows[i].id == host_sel_id_)
            sel_ = i, kept = true;
    // Its row is gone (an ask given up, a guest who left, a row that only shows with guests in):
    // the row now under the cursor is another one, and this press was not meant for it.
    if (host_sel_id_ != -1 && !kept)
        kept_lost_us_ = net::now_us();
    const bool lost = stay::too_soon(kept_lost_us_, net::now_us());
    if (p & kUp)
        sel_ = (sel_ + n - 1) % n, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % n, platform::blip(platform::Blip::move);
    sel_ = clampi(sel_, 0, n - 1);
    const Row &r = rows[sel_];
    host_sel_kind_ = r.kind;
    host_sel_id_ = r.id;
    if (lost && (p & (pad::kCross | pad::kSquare | pad::kTriangle | kLeftB | kRight)))
    {
        platform::blip(platform::Blip::bad);
        return;
    }
    const CompanionDoc &d = v.doc;
    const bool cross = p & pad::kCross, left = p & kLeftB, right = p & kRight;
    const bool change = cross || left || right;
    auto ok = [](bool sent) { platform::blip(sent ? platform::Blip::choose : platform::Blip::bad); };
    const bool owner = owner_here(d);
    switch (r.kind)
    {
    case Row::pair:
        if (cross)
            ok(host_->pair());
        break;
    case Row::rp_enable:
        if (cross)
        {
            // A change to the console's settings: a second press says yes.
            const std::uint64_t now = net::now_us();
            if (now > rp_confirm_until_)
            {
                rp_confirm_until_ = now + 5000000;
                platform::blip(platform::Blip::choose);
                break;
            }
            rp_confirm_until_ = 0;
            helper::Rp rp;
            char err[32] = {};
            const bool done = helper::rp_enable(rp, err, sizeof err);
            log("helper: turn on Remote Play: %s", done ? "done" : err);
            pthread_mutex_lock(&helper_lock_);
            if (done)
                helper_.rp = rp, helper_.rp_known = true, helper_.error[0] = 0;
            else
                std::snprintf(helper_.error, sizeof helper_.error, tr(S::host_rp_enable_failed), err);
            pthread_mutex_unlock(&helper_lock_);
            ok(done);
        }
        break;
    case Row::rp_pin:
        if (cross)
        {
            helper::Pin pin;
            char err[32] = {};
            bool done;
            if (!std::strcmp(helper_view_.pin.state, "waiting"))
            {
                done = helper::pin_cancel();
                std::snprintf(pin.state, sizeof pin.state, "%s", "idle");
            }
            else
                done = helper::pin_request(pin, err, sizeof err);
            log("helper: Remote Play PIN %s: %s", pin.state, done ? "ok" : err);
            pthread_mutex_lock(&helper_lock_);
            if (done)
                helper_.pin = pin, helper_.error[0] = 0;
            else if (!std::strcmp(err, "rp_off")) // the helper no longer turns it on by itself: Turn on Remote Play asks
                std::snprintf(helper_.error, sizeof helper_.error, "%s", tr(S::host_rp_off_here));
            else
                std::snprintf(helper_.error, sizeof helper_.error, tr(S::host_rp_pin_failed), err);
            pthread_mutex_unlock(&helper_lock_);
            ok(done);
        }
        break;
    case Row::ask:
        if (cross)
            ok(host_->decide(r.id, true));
        if (p & pad::kSquare)
            ok(host_->decide(r.id, false));
        if (p & pad::kTriangle)
            for (int k = 0; k < d.n_asks; ++k)
                if (d.asks[k].id == r.id)
                {
                    // (someone asking to watch takes no seat: neither applies)
                    if (d.asks[k].viewer)
                        break;
                    // the host's own device: "It's me" puts it on Player 1 (the stream's controller)
                    if (d.asks[k].own)
                        ok(host_->its_me(r.id));
                    else if (d.asks[k].group_size > 1)
                        ok(host_->allow_group(r.id));
                }
        break;
    case Row::seat_ask:
        // the lowest free seat (never Player 1), or "not now" (they are told and may ask again)
        if (cross)
            ok(host_->give_seat(r.id, 0));
        if (p & pad::kSquare)
            ok(host_->seat_ask_no(r.id));
        break;
    case Row::open:
        if (cross)
            ok(host_->invite(false));
        break;
    case Row::host_start:
        if (cross)
        {
            // opening a room is the stream user's or the owner's, like every loosening action
            if (!owner)
                return host_action_denied(d);
            platform::blip(platform::Blip::choose);
            open_host_start();
        }
        break;
    case Row::new_code:
        if (cross)
            ok(host_->invite(true));
        break;
    case Row::close:
        if (cross)
        {
            if (!owner)
                return host_action_denied(d);
            platform::blip(platform::Blip::choose);
            open_confirm_close(d);
        }
        break;
    case Row::guest:
        if (p & (pad::kTriangle | pad::kCross))
        {
            if (const CompanionDoc::Guest *g = guest_of(d, r.id))
            {
                // their menu: the controller (take back / give back), a PS5 user instead, ...
                menu_player_ = g->player;
                menu_guest_ = g->id;
                menu_blocked_ = false;
                menu_viewer_ = false;
                menu_act_ = -1;
                platform::blip(platform::Blip::choose);
                go(Screen::menu);
            }
        }
        break;
    case Row::viewer:
        if (p & (pad::kTriangle | pad::kCross))
        {
            // their menu, by who they are: a viewer who left meanwhile opens nothing
            if (const CompanionDoc::Viewer *w = stay::viewer_of(d, r.id))
            {
                menu_player_ = 0;
                menu_guest_ = w->id;
                menu_blocked_ = false;
                menu_viewer_ = true;
                menu_act_ = -1;
                platform::blip(platform::Blip::choose);
                go(Screen::menu);
            }
        }
        break;
    case Row::room_viewers:
        if (change)
        {
            // How many may watch: 0 (nobody) to 16. Fewer never removes someone already watching.
            int m = d.viewers_max + (left ? -1 : 1);
            if (m < 0)
                m = 16;
            if (m > 16)
                m = 0;
            char b[8];
            std::snprintf(b, sizeof b, "%d", m);
            ok(host_->room_set("viewers", b));
        }
        break;
    case Row::room_pause_all:
        if (cross)
        {
            // pause everyone watching, or - when the host has them all paused - bring them back
            bool any_on = false;
            for (int k = 0; k < d.n_viewers; ++k)
                any_on = any_on || std::strcmp(d.viewers[k].pause, "host") != 0;
            ok(host_->viewers_pause_all(any_on));
        }
        break;
    case Row::room_vis:
        if (change)
        {
            // Private or Public (13.1.10: an older PS5Upload's "friends" is Private)
            const int at = !std::strcmp(d.room.vis, "public") ? 2 : 0;
            const int to = at == 2 ? 0 : 2;
            // wider is loosening: the owner only; Public also needs the notice and one confirm
            if (to > at && !owner)
                return host_action_denied(d);
            if (to == 2)
            {
                if (!need_notice(static_cast<int>(notice::Need::public_room), Pending::make_public))
                    return;
                if (!settings_.public_ok)
                {
                    confirm_ = Confirm{};
                    confirm_.act = Confirm::make_public;
                    std::snprintf(confirm_.title, sizeof confirm_.title, "%s", tr(S::public_first));
                    go(Screen::confirm);
                    return;
                }
            }
            char js[24];
            std::snprintf(js, sizeof js, "\"%s\"", to == 2 ? "public" : "private");
            ok(host_->room_set("visibility", js));
            // Private rooms show in the rooms list as a locked card: say what it shows
            if (to < 2)
                std::snprintf(note_, sizeof note_, "%s %s", tr(S::vis_note), tr(S::vis_locked_sub));
            else
                std::snprintf(note_, sizeof note_, "%s", tr(S::vis_note));
            note_until_ = net::now_us() + (to < 2 ? 7000000 : 4000000);
        }
        break;
    case Row::room_pw:
        if (cross)
        {
            if (!d.room.password)
                open_keyboard(Kb::room_pw, tr(S::kb_title_newpw), "", 64, true);
            else if (!owner)
                return host_action_denied(d);
            else
            {
                confirm_ = Confirm{};
                confirm_.act = Confirm::remove_pw;
                std::snprintf(confirm_.title, sizeof confirm_.title, "%s", tr(S::remove_pw_q));
                go(Screen::confirm);
            }
        }
        break;
    case Row::sw_max:
        if (change)
        {
            // Room size 2-4 counts you; the engine keeps max_players (friends) as size - 1.
            int m = d.max_players + (left ? -1 : 1);
            if (m < 1)
                m = d.max_guests;
            if (m > d.max_guests)
                m = 1;
            if (m < d.n_guests)
            {
                std::snprintf(note_, sizeof note_, tr(S::size_below), d.n_guests + 1);
                note_until_ = net::now_us() + 4000000;
                platform::blip(platform::Blip::bad);
                break;
            }
            char b[8];
            std::snprintf(b, sizeof b, "%d", m);
            ok(host_->set_switch("max_players", b));
        }
        break;
    case Row::room_ap_friends:
        if (change)
        {
            if (!d.room.approve_friends && !owner)
                return host_action_denied(d);
            ok(host_->room_set("approval", d.room.approve_friends ? "{\"friends\":false}" : "{\"friends\":true}"));
        }
        break;
    case Row::room_ap_password:
        if (change)
        {
            if (!d.room.approve_password && !owner)
                return host_action_denied(d);
            ok(host_->room_set("approval", d.room.approve_password ? "{\"password\":false}" : "{\"password\":true}"));
        }
        break;
    case Row::room_chat:
        if (change)
        {
            static const char *modes[] = {"off", "quick", "on"};
            int at = !std::strcmp(d.room.chat, "on") ? 2 : !std::strcmp(d.room.chat, "quick") ? 1 : 0;
            at = (at + (left ? 2 : 1)) % 3;
            if (at && !need_notice(static_cast<int>(notice::Need::chat), Pending::chat_on))
                return;
            char js[16];
            std::snprintf(js, sizeof js, "\"%s\"", modes[at]);
            ok(host_->room_set("chat", js));
        }
        break;
    case Row::room_voice:
        if (change)
        {
            static const char *modes[] = {"off", "ptt", "open"};
            int at = !std::strcmp(d.room.voice, "open") ? 2 : !std::strcmp(d.room.voice, "ptt") ? 1 : 0;
            at = (at + (left ? 2 : 1)) % 3;
            if (at && !need_notice(static_cast<int>(notice::Need::voice), Pending::chat_on))
                return;
            char js[16];
            std::snprintf(js, sizeof js, "\"%s\"", modes[at]);
            ok(host_->room_set("voice", js));
        }
        break;
    case Row::room_start_muted:
        if (change)
            ok(host_->room_set("start_muted", d.room.start_muted ? "false" : "true"));
        break;
    case Row::room_mute_all:
        if (cross)
        {
            bool any_unmuted = false;
            for (int k = 0; k < d.n_guests; ++k)
                any_unmuted = any_unmuted || !d.guests[k].muted_voice;
            ok(host_->mute_all(any_unmuted));
        }
        break;
    case Row::room_take_all:
        if (cross)
        {
            // every player's controller at once: asked first (they stay and can watch)
            confirm_ = Confirm{};
            confirm_.act = Confirm::take_all;
            std::snprintf(confirm_.title, sizeof confirm_.title, "%s", tr(S::take_all_q));
            platform::blip(platform::Blip::choose);
            go(Screen::confirm);
        }
        break;
    case Row::room_lock:
        if (cross)
        {
            if (d.room.locked && !owner)
                return host_action_denied(d);
            ok(host_->room_set("lock", d.room.locked ? "false" : "true"));
        }
        break;
    case Row::room_blocked:
        if (cross)
        {
            menu_blocked_ = true;
            menu_tag_[0] = 0;
            platform::blip(platform::Blip::choose);
            go(Screen::menu);
        }
        break;
    case Row::room_name:
        if (cross)
            open_keyboard(Kb::room_name, tr(S::kb_title_room), d.room.name, 32, false);
        break;
    case Row::chat_open:
        if (cross)
            chat_open(true);
        break;
    case Row::hv_mic:
        if (change && !host_mic_switch(!hv_mic_) && screen_ != Screen::notice)
            platform::blip(platform::Blip::bad);
        break;
    case Row::hv_how:
        if (change)
        {
            settings_.voice_ptt = !settings_.voice_ptt;
            save();
            platform::blip(platform::Blip::choose);
        }
        break;
    case Row::hv_person:
    {
        // ←/→ volume (10 % steps, 0-200), □ mute: for this TV only
        const int id = static_cast<int>(r.id);
        if (left || right)
        {
            hv_mixer_.set_volume(id, hv_mixer_.volume(id) + (left ? -10 : 10));
            platform::voice_volume(id, hv_mixer_.volume(id), hv_mixer_.muted(id));
            platform::blip(platform::Blip::move);
        }
        if (p & pad::kSquare)
        {
            hv_mixer_.set_muted(id, !hv_mixer_.muted(id));
            platform::voice_volume(id, hv_mixer_.volume(id), hv_mixer_.muted(id));
            platform::blip(platform::Blip::choose);
        }
        break;
    }
    case Row::room_ready:
        if (cross)
        {
            // one at a time, at most one a minute (the engine says why it didn't start one)
            if (d.room.ready_left_s >= 0)
            {
                platform::blip(platform::Blip::bad);
                break;
            }
            ok(host_->ready_check());
        }
        break;
    case Row::sw_block:
        if (change)
        {
            if (d.block_system_buttons && !owner)
                return host_action_denied(d);
            ok(host_->set_switch("block_system_buttons", d.block_system_buttons ? "false" : "true"));
        }
        break;
    case Row::sw_seat:
        if (change)
        {
            if (!d.stream_seat && !owner)
                return host_action_denied(d);
            ok(host_->set_switch("stream_seat", d.stream_seat ? "false" : "true"));
        }
        break;
    case Row::sw_invites:
        if (change)
        {
            if (!std::strcmp(d.invites, "wifi") && !owner)
                return host_action_denied(d);
            ok(host_->set_switch("invites", std::strcmp(d.invites, "wifi") ? "\"wifi\"" : "\"anywhere\""));
        }
        break;
    case Row::sw_awake:
        if (change)
        {
            static const char *modes[] = {"off", "transfers", "always"};
            int at = 0;
            for (int i = 0; i < 3; ++i)
                if (!std::strcmp(d.keep_awake, modes[i]))
                    at = i;
            at = (at + (left ? 2 : 1)) % 3;
            ok(host_->keep_awake(modes[at]));
        }
        break;
    case Row::tab_hint: break;
    }
}

// ---- the player menu and the blocked list ----------------------------------------------------
namespace
{
// One row of a person's menu (host_menu.hpp): a player's, or a viewer's.
using MenuItem = host_menu::Item;

int menu_items(const CompanionDoc &d, const CompanionDoc::Guest &g, MenuItem *out, int cap) noexcept
{
    return host_menu::player_items(d, g, out, cap);
}

// The words on a row of either menu.
void menu_label(const MenuItem &it, const CompanionDoc::Guest *g, const CompanionDoc::Viewer *w, char *t,
                std::size_t cap) noexcept
{
    const bool muted_voice = g ? g->muted_voice : w && w->muted_voice;
    const bool muted_chat = g ? g->muted_chat : w && w->muted_chat;
    switch (it.act)
    {
    case MenuItem::mute_voice: std::snprintf(t, cap, "%s", tr(muted_voice ? S::pm_unmute_voice : S::pm_mute_voice)); break;
    case MenuItem::mute_chat: std::snprintf(t, cap, "%s", tr(muted_chat ? S::pm_unmute_chat : S::pm_mute_chat)); break;
    case MenuItem::give_p1: std::snprintf(t, cap, "%s", tr(S::pm_give_p1)); break;
    case MenuItem::take_back: std::snprintf(t, cap, "%s", tr(S::pm_take_p1)); break;
    case MenuItem::move: std::snprintf(t, cap, tr(S::pm_move_to), it.to); break;
    case MenuItem::remove: std::snprintf(t, cap, "%s", tr(S::pm_remove)); break;
    case MenuItem::to_watch: std::snprintf(t, cap, "%s", tr(S::vw_pm_watch)); break;
    // "Resume" only what the host paused: a pause to keep the game smooth ends by itself
    case MenuItem::v_pause:
        std::snprintf(t, cap, "%s", tr(w && !std::strcmp(w->pause, "host") ? S::vw_pm_resume : S::vw_pm_pause));
        break;
    case MenuItem::v_talk: std::snprintf(t, cap, "%s", tr(w && w->talk ? S::vw_pm_talk_off : S::vw_pm_talk_on)); break;
    case MenuItem::v_seat: std::snprintf(t, cap, tr(S::vw_pm_seat), it.to); break;
    case MenuItem::pad_take: std::snprintf(t, cap, "%s", tr(S::pm_pad_take)); break;
    case MenuItem::pad_give: std::snprintf(t, cap, "%s", tr(S::pm_pad_give)); break;
    case MenuItem::retry: std::snprintf(t, cap, "%s", tr(S::pm_retry_pick)); break;
    case MenuItem::give_user: std::snprintf(t, cap, "%s", tr(S::pm_give_user)); break;
    }
}
} // namespace

void App::input_menu(std::uint32_t p) noexcept
{
    const CompanionDoc d = host_view().doc;
    if (p & pad::kCircle)
        return back();
    MenuItem items[16];
    // The person this menu is for, as the room has them now: a viewer's menu is no player's (a
    // viewer given a seat meanwhile is a player, with a player's menu), and the other way round.
    const CompanionDoc::Guest *mg = menu_blocked_ || menu_viewer_ ? nullptr : guest_of(d, menu_guest_);
    const CompanionDoc::Viewer *mv = !menu_blocked_ && menu_viewer_ ? stay::viewer_of(d, menu_guest_) : nullptr;
    if (!menu_blocked_ && !mg && !mv)
        return back(); // they left meanwhile
    const int n = menu_blocked_ ? d.room.n_blocked
                  : mv          ? host_menu::viewer_items(d, *mv, items, 16)
                                : menu_items(d, *mg, items, 16);
    if (!n)
        return back();
    // the blocked row kept by its tag: the list changes under the cursor
    if (const int at = menu_blocked_ ? stay::blocked_at(d.room, menu_tag_) : -1; at >= 0)
        sel_ = at;
    // a player's menu: the row kept by what it does (a seat that frees or fills adds or takes a
    // "Move to" row, and "Remove" must not become "Move" under the cursor)
    bool lost = false;
    if (!menu_blocked_ && menu_act_ >= 0)
    {
        lost = true;
        for (int i = 0; i < n; ++i)
            if (static_cast<int>(items[i].act) == menu_act_ && items[i].to == menu_to_)
                sel_ = i, lost = false;
    }
    if (p & kUp)
        sel_ = (sel_ + n - 1) % n, platform::blip(platform::Blip::move);
    if (p & kDown)
        sel_ = (sel_ + 1) % n, platform::blip(platform::Blip::move);
    sel_ = clampi(sel_, 0, n - 1);
    if (menu_blocked_)
        std::snprintf(menu_tag_, sizeof menu_tag_, "%s", d.room.blocked[sel_].tag);
    else
        menu_act_ = static_cast<int>(items[sel_].act), menu_to_ = items[sel_].to;
    if (lost)
        kept_lost_us_ = net::now_us();
    lost = stay::too_soon(kept_lost_us_, net::now_us());
    if (!(p & pad::kCross))
        return;
    if (lost)
    {
        platform::blip(platform::Blip::bad);
        return;
    }
    auto ok = [](bool sent) { platform::blip(sent ? platform::Blip::choose : platform::Blip::bad); };
    if (menu_blocked_)
    {
        // letting someone back in is loosening: the owner only, and said in words first
        if (!owner_here(d))
            return host_action_denied(d);
        const auto &b = d.room.blocked[sel_];
        confirm_ = Confirm{};
        confirm_.act = Confirm::unblock;
        std::snprintf(confirm_.tag, sizeof confirm_.tag, "%s", b.tag);
        if (b.name[0] && b.tag[0])
            std::snprintf(confirm_.who, sizeof confirm_.who, "%s · %s", b.name, b.tag);
        else
            std::snprintf(confirm_.who, sizeof confirm_.who, "%s", b.name[0] ? b.name : b.tag);
        std::snprintf(confirm_.title, sizeof confirm_.title, tr(S::unblock_q), confirm_.who);
        platform::blip(platform::Blip::choose);
        go(Screen::confirm);
        return;
    }
    if (mv)
    {
        // a viewer: named by id in everything (they have no player number)
        switch (items[sel_].act)
        {
        case MenuItem::v_pause: ok(host_->viewer_pause(mv->id, std::strcmp(mv->pause, "host") != 0)); break;
        case MenuItem::v_talk: ok(host_->viewer_talk(mv->id, !mv->talk)); break;
        case MenuItem::mute_chat: ok(host_->mute_viewer(mv->id, mv->muted_voice, !mv->muted_chat)); break;
        case MenuItem::v_seat:
            ok(host_->give_seat(mv->id, items[sel_].to));
            back();
            break;
        case MenuItem::remove:
        {
            const CompanionDoc::Viewer copy = *mv;
            back();
            open_confirm_remove(copy);
            break;
        }
        default: break;
        }
        return;
    }
    const CompanionDoc::Guest *g = mg;
    switch (items[sel_].act)
    {
    case MenuItem::to_watch:
        // by who they are, not by their seat: their place among the players is free again
        ok(host_->to_watch(g->id));
        back();
        break;
    case MenuItem::v_pause:
    case MenuItem::v_talk:
    case MenuItem::v_seat: break;
    // Quick Play (13.1.12): by who they are, never by their seat
    case MenuItem::pad_take: ok(host_->take_back(g->id)); break;
    case MenuItem::pad_give: ok(host_->give_back(g->id)); break;
    case MenuItem::retry: ok(host_->retry_pick(g->id)); break;
    case MenuItem::give_user:
    {
        const long long id = g->id;
        platform::blip(platform::Blip::choose);
        back();
        open_assign(id);
        break;
    }
    case MenuItem::mute_voice: ok(host_->mute(g->player, !g->muted_voice, g->muted_chat)); break;
    case MenuItem::mute_chat: ok(host_->mute(g->player, g->muted_voice, !g->muted_chat)); break;
    case MenuItem::give_p1:
        // a friend on the host's user (saves, trophies): the owner only
        if (!owner_here(d))
            return host_action_denied(d);
        ok(host_->seat(g->player, 1));
        back();
        break;
    case MenuItem::take_back:
        ok(host_->seat(g->player, 0));
        back();
        break;
    case MenuItem::move:
        ok(host_->seat(g->player, items[sel_].to));
        back();
        break;
    case MenuItem::remove:
    {
        const CompanionDoc::Guest copy = *g;
        back();
        open_confirm_remove(copy);
        break;
    }
    }
}

void App::draw_menu(Canvas &c) noexcept
{
    const CompanionDoc d = host_view().doc;
    if (menu_blocked_)
    {
        char t[96];
        std::snprintf(t, sizeof t, tr(S::room_blocked), d.room.n_blocked);
        draw_frame(c, t);
        const int kept = stay::blocked_at(d.room, menu_tag_);
        const int at = kept >= 0 ? kept : sel_;
        for (int i = 0; i < d.room.n_blocked && i < 8; ++i)
        {
            char r[160], who[64];
            std::snprintf(who, sizeof who, "%s · %s", d.room.blocked[i].name, d.room.blocked[i].tag);
            std::snprintf(r, sizeof r, tr(S::room_unblock), who);
            draw_row(c, kLeft, 230 + i * 100, 1100, 86, at == i, r, nullptr);
        }
    }
    else
    {
        const CompanionDoc::Guest *g = menu_viewer_ ? nullptr : guest_of(d, menu_guest_);
        const CompanionDoc::Viewer *w = menu_viewer_ ? stay::viewer_of(d, menu_guest_) : nullptr;
        char head[120];
        if (w)
            std::snprintf(head, sizeof head, tr(S::vw_row), w->name[0] ? w->name : tr(S::host_friend));
        draw_frame(c, w ? head : g && g->name[0] ? g->name : tr(S::host_friend));
        // where they are in choosing who they are on the PS5 (Quick Play), or who they play as
        if (g)
        {
            char pa[300];
            if (guest_status(d, *g, pa, sizeof pa))
                c.text(Font::small, kLeft, 172, pa, col::muted, 1500);
        }
        if (g || w)
        {
            MenuItem items[16];
            const int n = w ? host_menu::viewer_items(d, *w, items, 16) : menu_items(d, *g, items, 16);
            // the cursor on the row it was on, by what the row does (input_menu)
            bool kept = menu_act_ < 0;
            if (menu_act_ >= 0)
                for (int i = 0; i < n; ++i)
                    if (static_cast<int>(items[i].act) == menu_act_ && items[i].to == menu_to_)
                        sel_ = i, kept = true;
            if (n && !kept)
                kept_lost_us_ = net::now_us(); // another row slid under the cursor (stay::too_soon)
            sel_ = n ? clampi(sel_, 0, n - 1) : 0;
            if (n)
                menu_act_ = static_cast<int>(items[sel_].act), menu_to_ = items[sel_].to;
            for (int i = 0; i < n; ++i)
            {
                char t[160];
                menu_label(items[i], g, w, t, sizeof t);
                draw_row(c, kLeft, 230 + i * 86, 1100, 76, sel_ == i, t, nullptr);
            }
        }
    }
    const int g[] = {G_CROSS, G_CIRCLE};
    const S l[] = {S::hint_choose, S::hint_back};
    draw_hints(c, g, l, 2);
}

// ---- confirms (ending or loosening, in words first) -------------------------------------------
void App::input_confirm(std::uint32_t p) noexcept
{
    const bool remove = confirm_.act == Confirm::remove;
    const bool hub_ask = confirm_.act == Confirm::hub_invite;
    const int n = remove ? 4 : hub_ask ? 3 : 2;
    if (p & pad::kCircle)
    {
        if (hub_ask)
            hub_inv_ = invite::Invite{}; // not used: gone (it may hold a password)
        return back();
    }
    if (p & kUp)
        confirm_.sel = (confirm_.sel + n - 1) % n, platform::blip(platform::Blip::move);
    if (p & kDown)
        confirm_.sel = (confirm_.sel + 1) % n, platform::blip(platform::Blip::move);
    if (!(p & pad::kCross))
        return;
    if (hub_ask)
    {
        // An invite for a room on a hub not in the list: this once, saved and used, or nothing.
        invite::Invite inv = hub_inv_;
        hub_inv_ = invite::Invite{};
        char url[128];
        if (confirm_.sel == 2 || !hubs::normalize(inv.hub, url, sizeof url))
        {
            std::memset(inv.password, 0, sizeof inv.password);
            return back();
        }
        if (confirm_.sel == 1)
        {
            const hubs::List::Add a = hubs_.add("", url);
            if (a == hubs::List::Add::added)
                save_hubs();
            log("hubs: an invite's hub %s", a == hubs::List::Add::added ? "saved" : a == hubs::List::Add::full ? "not saved (the list is full)" : "not saved");
        }
        else
            log("hubs: an invite's hub, used this once");
        platform::blip(platform::Blip::choose);
        back();
        join_invite_at(inv, url);
        std::memset(inv.password, 0, sizeof inv.password);
        return;
    }
    const int go_row = remove ? 2 : 0, cancel_row = remove ? 3 : 1;
    if (remove && confirm_.sel == 0)
    {
        confirm_.block_room = !confirm_.block_room;
        platform::blip(platform::Blip::choose);
        return;
    }
    if (remove && confirm_.sel == 1)
    {
        confirm_.block_always = !confirm_.block_always;
        platform::blip(platform::Blip::choose);
        return;
    }
    if (confirm_.sel == cancel_row)
        return back();
    if (confirm_.sel != go_row)
        return;
    bool sent = false;
    switch (confirm_.act)
    {
    case Confirm::close_room: sent = host_->close_together(); break;
    case Confirm::remove:
    {
        if (confirm_.viewer)
        {
            // someone watching, by id: gone (or seated meanwhile) and nobody is removed
            if (!stay::viewer_of(host_view().doc, confirm_.guest))
            {
                platform::blip(platform::Blip::bad);
                back();
                std::snprintf(note_, sizeof note_, "%s", tr(S::vw_gone));
                note_until_ = net::now_us() + 4000000;
                return;
            }
            sent = host_->kick_viewer(confirm_.guest, confirm_.block_always ? "always" : confirm_.block_room ? "room" : nullptr);
            break;
        }
        // the person asked about, looked up now: if they left, whoever took the seat stays
        const int seat = stay::seat_of(host_view().doc, confirm_.guest);
        if (!seat)
        {
            platform::blip(platform::Blip::bad);
            back();
            std::snprintf(note_, sizeof note_, "%s", tr(S::rm_gone));
            note_until_ = net::now_us() + 4000000;
            return;
        }
        sent = host_->kick_block(seat, confirm_.block_always ? "always" : confirm_.block_room ? "room" : nullptr);
        break;
    }
    case Confirm::unblock:
        // still blocked (someone else here, or PS5Upload, may have let them back in already)
        sent = stay::blocked_at(host_view().doc.room, confirm_.tag) >= 0 && host_->unblock(confirm_.tag);
        break;
    case Confirm::make_public:
        settings_.public_ok = true;
        save();
        sent = host_->room_set("visibility", "\"public\"");
        break;
    case Confirm::host_public:
        // said yes once: back on "Host a room", and Start goes on from there
        settings_.public_ok = true;
        save();
        platform::blip(platform::Blip::choose);
        back();
        send_host_start();
        return;
    case Confirm::remove_pw: sent = host_->room_set("password", "\"\""); break;
    case Confirm::take_all: sent = host_->take_back_all(); break;
    case Confirm::forget_all:
        for (auto &h : settings_.hosts)
            h = Host{};
        save();
        friends_.forget_all();
        save_friends();
        std::snprintf(note_, sizeof note_, "%s", tr(S::set_forgot));
        note_until_ = net::now_us() + 3000000;
        sent = true;
        break;
    case Confirm::remove_hub:
    {
        const bool was_used = confirm_.hub == hubs_.selected();
        sent = hubs_.remove(confirm_.hub);
        if (sent)
        {
            save_hubs();
            if (was_used)
                apply_hub(); // the official hub now
            std::snprintf(note_, sizeof note_, "%s", tr(S::hubs_removed));
            note_until_ = net::now_us() + 3000000;
        }
        break;
    }
    case Confirm::hub_invite: break; // above
    case Confirm::forget_host:
        if (const Host *h = settings_.find(confirm_.host_addr, confirm_.host_port))
        {
            settings_.forget(h);
            save();
            sent = true;
        }
        break;
    }
    platform::blip(sent ? platform::Blip::choose : platform::Blip::bad);
    back();
}

void App::draw_confirm(Canvas &c) noexcept
{
    draw_frame(c, nullptr);
    int y = 200;
    y += c.text_wrap(Font::title, kLeft, y, 1500, confirm_.title, col::text) + 50;
    const bool remove = confirm_.act == Confirm::remove;
    S go_label = S::room_close, cancel_label = S::keep_open;
    char unblock[160] = {};
    if (remove)
    {
        draw_row(c, kLeft, y, 1100, 90, confirm_.sel == 0, tr(S::rm_block_room), nullptr, confirm_.block_room ? "✓" : "–");
        y += 106;
        draw_row(c, kLeft, y, 1100, 90, confirm_.sel == 1, tr(S::rm_block_always), nullptr, confirm_.block_always ? "✓" : "–");
        y += 126;
        go_label = S::rm_go, cancel_label = S::cancel;
    }
    else if (confirm_.act == Confirm::make_public || confirm_.act == Confirm::host_public)
        go_label = S::make_public, cancel_label = S::cancel;
    else if (confirm_.act == Confirm::remove_pw)
        go_label = S::remove_pw_go, cancel_label = S::cancel;
    else if (confirm_.act == Confirm::take_all)
        go_label = S::take_all_go, cancel_label = S::cancel;
    else if (confirm_.act == Confirm::forget_all || confirm_.act == Confirm::forget_host)
        go_label = S::hint_forget, cancel_label = S::cancel;
    else if (confirm_.act == Confirm::remove_hub)
        go_label = S::hint_remove, cancel_label = S::cancel;
    else if (confirm_.act == Confirm::hub_invite)
    {
        draw_row(c, kLeft, y, 800, 96, confirm_.sel == 0, tr(S::hub_once), nullptr);
        draw_row(c, kLeft, y + 112, 800, 96, confirm_.sel == 1, tr(S::hub_save), nullptr);
        draw_row(c, kLeft, y + 224, 800, 96, confirm_.sel == 2, tr(S::cancel), nullptr);
        const int g[] = {G_CROSS, G_CIRCLE};
        const S l[] = {S::hint_choose, S::hint_back};
        draw_hints(c, g, l, 2);
        return;
    }
    else if (confirm_.act == Confirm::unblock)
    {
        std::snprintf(unblock, sizeof unblock, tr(S::room_unblock), confirm_.who);
        cancel_label = S::cancel;
    }
    const int go_row = remove ? 2 : 0;
    draw_row(c, kLeft, y, 800, 96, confirm_.sel == go_row, unblock[0] ? unblock : tr(go_label), nullptr);
    draw_row(c, kLeft, y + 112, 800, 96, confirm_.sel == go_row + 1, tr(cancel_label), nullptr);
    const int g[] = {G_CROSS, G_CIRCLE};
    const S l[] = {S::hint_choose, S::hint_back};
    draw_hints(c, g, l, 2);
}

// ---- drawing the host screen ------------------------------------------------------------------
void App::draw_host(Canvas &c, const CompanionView &v) noexcept
{
    refresh_helper_view();
    draw_frame(c, tr(S::home_host));
    char buf[400];
    const CompanionDoc &d = v.doc;
    // Which computer (or phone, or NAS) runs the room: "Hosted from Alex's PC".
    const char *name = d.engine_name[0] ? d.engine_name : engine_name_[0] ? engine_name_ : addr_;
    std::snprintf(buf, sizeof buf, tr(S::host_from), name);
    c.text(Font::small, kLeft, kTop + 66, buf, col::muted);
    // the tabs, top right: L1 [ My room | Remote Play | This PS5 ] R1 (top left in a right-to-left
    // language, where the title sits on the right)
    {
        const S tabs[] = {S::tab_room, S::tab_rp, S::tab_ps5};
        int tw = 0;
        for (const S t : tabs)
            tw += Canvas::text_width(Font::body, tr(t)) + 48;
        int x = ui::i18n::right_to_left() ? kLeft : ui::kW - 140 - tw - 120;
        x += c.button(Canvas::Glyph::l1, x, kTop + 2, 40) + 12;
        for (int i = 0; i < 3; ++i)
        {
            const int w = Canvas::text_width(Font::body, tr(tabs[i])) + 36;
            if (i == host_tab_)
                c.round_rect(x, kTop - 4, w, 54, 14, col::accent);
            c.text(Font::body, x + 18, kTop + 4, tr(tabs[i]), i == host_tab_ ? col::on_accent : col::muted);
            x += w + 12;
        }
        c.button(Canvas::Glyph::r1, x, kTop + 2, 40);
    }
    Row rows[64];
    const int n = host_rows(v, rows, 64);
    // the selection kept by identity, and what it is on now remembered (a press acts on the row
    // that was shown under the cursor, input_host)
    bool kept = false;
    for (int i = 0; i < n; ++i)
        if (rows[i].kind == host_sel_kind_ && rows[i].id == host_sel_id_)
            sel_ = i, kept = true;
    sel_ = n ? clampi(sel_, 0, n - 1) : 0;
    if (n)
    {
        if (host_sel_id_ != -1 && !kept)
            kept_lost_us_ = net::now_us(); // another row slid under the cursor (stay::too_soon)
        host_sel_kind_ = rows[sel_].kind;
        host_sel_id_ = rows[sel_].id;
    }
    if (v.phase == CompanionView::connecting || v.phase == CompanionView::idle || v.phase == CompanionView::retrying)
    {
        const float t = static_cast<float>(net::now_us() % 1200000) / 1200000.0f;
        c.ring(kLeft + 40, 420, 36, 8, col::accent, t, 0.3f);
        c.text(Font::title, kLeft + 110, 392, tr(v.phase == CompanionView::retrying ? S::host_retrying : S::host_connecting), col::text);
        return;
    }
    if (v.phase == CompanionView::failed)
    {
        if (!std::strcmp(v.why, "old_engine"))
            c.text_wrap(Font::title, kLeft, 300, 1500, tr(S::host_old_engine), col::text);
        else
        {
            std::snprintf(buf, sizeof buf, tr(S::fail_unreachable), addr_);
            c.text_wrap(Font::title, kLeft, 300, 1500, !std::strcmp(v.why, "busy") ? tr(S::fail_busy) : buf, col::text);
        }
        const int g[] = {G_CROSS, G_CIRCLE};
        const S l[] = {S::hint_retry, S::hint_back};
        draw_hints(c, g, l, 2);
        return;
    }
    if (v.phase == CompanionView::unpaired || v.phase == CompanionView::pairing)
    {
        c.text(Font::title, kLeft, 260, tr(S::host_pair_title), col::text);
        int y = 330;
        if (d.address_hidden)
        {
            // PS5Upload runs in a container: only the helper's grant pairs (no code, no button).
            y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::host_address_hidden), col::warn) + 10;
            const int g[] = {G_CIRCLE};
            const S l[] = {S::hint_back};
            draw_hints(c, g, l, 1);
            return;
        }
        // A grant the helper held didn't pair: not a pairing PS5Upload forgot.
        if (!std::strcmp(v.auth, "grant_invalid"))
            y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::host_grant_failed), col::warn) + 10;
        else if (v.auth[0])
            y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::host_auth_dropped), col::warn) + 10;
        y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::host_pair_text), col::muted) + 30;
        if (v.phase == CompanionView::pairing && v.pair_left_s > 0)
        {
            c.round_rect(kLeft, y, 760, 200, 24, col::panel, 235);
            c.text_center(Font::huge, kLeft + 380, y + (200 - ui::font_height(Font::huge)) / 2, v.pair_display, col::text);
            y += 230;
            // one click on the computer: it shows the same code with a Pair button (F3)
            std::snprintf(buf, sizeof buf, tr(S::pair_confirm), d.engine_name[0] ? d.engine_name : "PS5Upload");
            y += c.text_wrap(Font::body, kLeft, y, 1500, buf, col::text) + 10;
            y += c.text_wrap(Font::small, kLeft, y, 1500, tr(S::host_pair_code_text), col::muted) + 10;
            std::snprintf(buf, sizeof buf, tr(S::host_pair_left), v.pair_left_s / 60, v.pair_left_s % 60);
            c.text(Font::small, kLeft, y, buf, col::muted);
        }
        else
        {
            if (v.phase == CompanionView::pairing)
                y += c.text_wrap(Font::body, kLeft, y, 1500, tr(S::host_pair_gone), col::warn) + 10;
            draw_row(c, kLeft, y, 800, 104, true, tr(S::host_pair_button), nullptr);
        }
        const int g[] = {G_CROSS, G_CIRCLE};
        const S l[] = {S::hint_choose, S::hint_back};
        draw_hints(c, g, l, 2);
        return;
    }
    if (v.phase != CompanionView::paired)
        return;

    int y = 200;
    const HelperState &hs = helper_view_;
    if (host_tab_ == 0)
    {
        // the room's line: name · visibility · n of size, the listing, your PS5 link
        if (d.together_open && d.room.known)
        {
            std::snprintf(buf, sizeof buf, tr(S::room_head), d.room.name, vis_text(d.room.vis), d.n_guests + 1,
                          d.room.size ? d.room.size : d.max_players + 1);
            // who watches, beside the players (a room that takes viewers, or has some)
            if (d.viewers_max > 0 || d.n_viewers)
            {
                std::size_t l = std::strlen(buf);
                std::snprintf(buf + l, sizeof buf - l, " · ");
                l = std::strlen(buf);
                std::snprintf(buf + l, sizeof buf - l, tr(S::vw_card_count), d.n_viewers,
                              d.viewers_max > d.n_viewers ? d.viewers_max : d.n_viewers);
            }
            if (d.room.game[0])
            {
                const std::size_t l = std::strlen(buf);
                std::snprintf(buf + l, sizeof buf - l, " · %s", d.room.game);
            }
            c.text(Font::body, kLeft, y, buf, col::text, 1100);
            y += 46;
            if (!std::strcmp(d.room.vis, "private"))
                buf[0] = 0;
            else if (!std::strcmp(d.room.listed, "listed"))
                std::snprintf(buf, sizeof buf, "%s", tr(S::listed_ok));
            else if (!std::strcmp(d.room.listed, "listing"))
                std::snprintf(buf, sizeof buf, "%s", tr(S::listed_listing));
            else if (d.room.listed_why[0])
                std::snprintf(buf, sizeof buf, tr(S::listed_not), listed_why(d.room.listed_why));
            else
                buf[0] = 0;
            if (d.room.locked)
                std::snprintf(buf, sizeof buf, "%s", tr(S::room_locked));
            if (buf[0])
            {
                c.text(Font::small, kLeft, y, buf, d.room.locked || d.room.listed_why[0] ? col::warn : col::muted, 1100);
                y += 40;
            }
            if (d.room.link_rtt >= 0)
            {
                const int bw = draw_bars(c, kLeft, y, rooms::bars_of(d.room.link_tier), false);
                std::snprintf(buf, sizeof buf, "%s · %d ms", tr(S::host_link), d.room.link_rtt);
                c.text(Font::small, kLeft + bw + 14, y + 4, buf, col::muted);
                y += 42;
            }
        }
        else if (d.playing)
        {
            std::snprintf(buf, sizeof buf, tr(S::host_playing),
                          !std::strcmp(d.codec, "h264") ? "H.264" : !std::strcmp(d.codec, "h265_hdr") ? "HEVC HDR" : "HEVC",
                          (d.bitrate_kbps + 500) / 1000);
            c.circle(kLeft + 10, y + 18, 9, col::good);
            c.text(Font::small, kLeft + 34, y + 4, buf, col::text, 1060);
            y += 44;
        }
        else
        {
            c.circle(kLeft + 10, y + 18, 9, col::muted);
            if (d.can_host)
                std::snprintf(buf, sizeof buf, tr(S::hs_idle), name);
            else
                std::snprintf(buf, sizeof buf, "%s", tr(S::host_idle));
            c.text(Font::small, kLeft + 34, y + 4, buf, col::muted, 1060);
            y += 44;
        }
    }
    else if (host_tab_ == 1)
    {
        // this console's Remote Play: what the helper says, then what the engine knows
        if (hs.present == 1 && hs.rp_known && !hs.rp.ready)
        {
            const S why = !hs.rp.service_on                               ? S::host_rp_off_here
                          : hs.rp.needs_user_permission && !hs.rp.user_on ? S::host_rp_user_here
                          : !hs.rp.psn_activated                          ? S::host_rp_account
                                                                          : S::host_rp_setup;
            c.circle(kLeft + 10, y + 18, 9, col::warn);
            c.text(Font::small, kLeft + 34, y + 4, tr(why), col::warn, 1060);
        }
        else
        {
            const bool good = d.rp_paired || (hs.present == 1 && hs.rp_known && hs.rp.ready);
            if (d.rp_paired)
                std::snprintf(buf, sizeof buf, tr(S::host_rp_ready), d.engine_name[0] ? d.engine_name : "PS5Upload");
            else
                std::snprintf(buf, sizeof buf, "%s", tr(good ? S::host_rp_on_here : S::host_rp_setup));
            c.circle(kLeft + 10, y + 18, 9, good ? col::good : col::warn);
            c.text(Font::small, kLeft + 34, y + 4, buf, good ? col::text : col::warn, 1060);
        }
        y += 44;
        const int helper_on = hs.present >= 0 ? hs.present : d.helper_present;
        if (helper_on >= 0)
        {
            c.circle(kLeft + 10, y + 18, 9, helper_on ? col::good : col::warn);
            c.text(Font::small, kLeft + 34, y + 4, tr(helper_on ? S::host_helper_on : S::host_helper_off),
                   helper_on ? col::text : col::warn, 1060);
            y += 44;
        }
        if (hs.error[0])
        {
            c.text(Font::small, kLeft + 34, y + 4, hs.error, col::warn, 1060);
            y += 44;
        }
    }
    // Quick Play (13.1.12): the host's own controller may have lost its user; the PS5 has no room
    // for another guest user
    if (host_tab_ == 0 && d.together_open)
    {
        if (d.host_fix)
        {
            if (d.host_fix_user[0])
                std::snprintf(buf, sizeof buf, tr(S::hf_user), d.host_fix_user);
            else
                std::snprintf(buf, sizeof buf, "%s", tr(S::hf_plain));
            c.circle(kLeft + 10, y + 18, 9, col::warn);
            y += c.text_wrap(Font::small, kLeft + 34, y + 4, 1066, buf, col::warn, 2) + 12;
        }
        if (d.users_full)
            y += c.text_wrap(Font::small, kLeft + 34, y + 4, 1066, tr(S::pk_users_full), col::muted, 2) + 12;
    }
    y += 10;
    const int row_h = 74, row_w = 1100;
    // a player's row is taller: their status line under their name
    auto height_of = [&](const Row &r) {
        char tmp[8];
        const CompanionDoc::Guest *g = r.kind == Row::guest ? guest_of(d, r.id) : nullptr;
        return g && guest_status(d, *g, tmp, sizeof tmp) ? 104 : row_h;
    };
    // the first row shown: the cursor's row always fits
    int first = 0;
    for (int i = sel_ < n ? sel_ : n - 1, used = 0; i >= 0; --i)
    {
        used += height_of(rows[i]);
        if (used > 930 - y)
        {
            first = i + 1;
            break;
        }
    }
    for (int i = first; i < n && y + height_of(rows[i]) - 10 <= 930; ++i)
    {
        const Row &r = rows[i];
        const int rh = height_of(r);
        const bool s = sel_ == i;
        char title[220];
        const char *value = nullptr;
        const char *sub = nullptr;
        static char vbuf[96];
        static char sbuf[300];
        title[0] = 0;
        int bars = -1;
        bool wait_user = false; // a player the host should look at (their turn ran out, controller off)
        bool talking = false;   // a person the host hears now (their voice row)
        switch (r.kind)
        {
        case Row::ask:
            for (int k = 0; k < d.n_asks; ++k)
                if (d.asks[k].id == r.id)
                {
                    const auto &a = d.asks[k];
                    const char *who = a.name[0] ? a.name : tr(S::host_friend);
                    if (a.viewer)
                    {
                        // "Sam wants to watch", with their device's tag and how they found the room
                        int o = std::snprintf(title, sizeof title, tr(S::vw_ask), who);
                        if (a.tag[0] && o < static_cast<int>(sizeof title))
                            o += std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", a.tag);
                        if (a.via[0] && o < static_cast<int>(sizeof title))
                            std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", src_text(a.via));
                    }
                    else if (a.own)
                        std::snprintf(title, sizeof title, tr(S::ask_own), who);
                    else if (a.group_size > 1)
                        std::snprintf(title, sizeof title, tr(S::ask_group), who, a.group_size);
                    else if (a.friend_ok || a.like_friend[0] || !std::strcmp(a.via, "friends"))
                    {
                        // Who it is, as far as it was checked: "played with you before" only for
                        // a friend pass PS5Upload verified; a friend's name without it is said so;
                        // "Friends" alone is a word anyone's app can say, so that ask is new here.
                        char named[80];
                        if (a.tag[0])
                            std::snprintf(named, sizeof named, "%s · %s", who, a.tag);
                        else
                            std::snprintf(named, sizeof named, "%s", who);
                        if (a.friend_ok)
                            std::snprintf(title, sizeof title, tr(S::ask_friend), named);
                        else if (a.like_friend[0])
                            std::snprintf(title, sizeof title, tr(S::ask_not_friend), named, a.like_friend);
                        else
                            std::snprintf(title, sizeof title, tr(S::ask_new), named);
                    }
                    else if (a.via[0] || a.tag[0])
                        std::snprintf(title, sizeof title, tr(S::ask_from), who, a.tag[0] ? a.tag : "-", src_text(a.via));
                    else
                        std::snprintf(title, sizeof title, tr(!std::strcmp(a.client_kind, "ps5") ? S::host_asks_ps5 : S::host_asks), who);
                    vbuf[0] = 0;
                    if (a.password_ok == 1)
                        std::snprintf(vbuf, sizeof vbuf, "%s", tr(S::ask_pw_ok));
                    if (a.rtt_hint >= 0)
                    {
                        const std::size_t l = std::strlen(vbuf);
                        std::snprintf(vbuf + l, sizeof vbuf - l, "%s", l ? " · " : "");
                        const std::size_t l2 = std::strlen(vbuf);
                        std::snprintf(vbuf + l2, sizeof vbuf - l2, tr(S::ask_about), a.rtt_hint);
                    }
                    if (vbuf[0])
                        value = vbuf;
                }
            break;
        case Row::seat_ask:
            if (const CompanionDoc::Viewer *w = stay::viewer_of(d, r.id))
            {
                // "Lee is watching and asks for a seat", with their device's tag
                int o = std::snprintf(title, sizeof title, tr(S::vw_asks_seat), w->name[0] ? w->name : tr(S::host_friend));
                if (w->tag[0] && o < static_cast<int>(sizeof title))
                    std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", w->tag);
            }
            break;
        case Row::open: std::snprintf(title, sizeof title, "%s", tr(d.room.known ? S::host_open_room : S::host_together_open)); break;
        case Row::host_start: std::snprintf(title, sizeof title, "%s", tr(S::hs_title)); break;
        case Row::new_code: std::snprintf(title, sizeof title, "%s", tr(S::host_new_code)); break;
        case Row::close: std::snprintf(title, sizeof title, "%s", tr(d.room.known ? S::room_close : S::host_close)); break;
        case Row::guest:
            if (const CompanionDoc::Guest *g = guest_of(d, r.id))
            {
                const char *gn = g->name[0] ? g->name : tr(S::host_friend);
                int o = std::snprintf(title, sizeof title, "%d · %s", g->player, gn);
                if (g->tag[0])
                    o += std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", g->tag);
                if (g->from_rooms)
                    o += std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", tr(S::pl_from_rooms));
                if (g->muted_voice)
                    o += std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", tr(S::ov_muted));

                bars = g->tier[0] ? rooms::bars_of(g->tier) : g->rtt_ms >= 0 ? rooms::bars_for_ms(g->rtt_ms) : -1;
                vbuf[0] = 0;
                if (g->rtt_ms >= 0)
                {
                    char way[64];
                    route_ui::guest_line(g->route, "", way, sizeof way);
                    std::snprintf(vbuf, sizeof vbuf, "%d ms%s%s", g->rtt_ms, way[0] ? " · " : "", way);
                    value = vbuf;
                }
                // where they are in choosing who they are on the PS5 (Quick Play): under the name
                if (guest_status(d, *g, sbuf, sizeof sbuf))
                    sub = sbuf;
                wait_user = pick::needs_host(pick::parse(g->pick));
                // said ready in the ready check shown now: first thing on the right
                if (g->ready && d.room.ready_left_s >= 0)
                {
                    char rv[96];
                    std::snprintf(rv, sizeof rv, "✓ %s%s%s", tr(S::ready_yes), vbuf[0] ? " · " : "", vbuf);
                    std::snprintf(vbuf, sizeof vbuf, "%s", rv);
                    value = vbuf;
                }
            }
            break;
        case Row::viewer:
            if (const CompanionDoc::Viewer *w = stay::viewer_of(d, r.id))
            {
                // "Watching · Sam · 4F2A", then their state: paused (and why), coming back, may talk
                int o = std::snprintf(title, sizeof title, tr(S::vw_row), w->name[0] ? w->name : tr(S::host_friend));
                if (w->tag[0] && o < static_cast<int>(sizeof title))
                    o += std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", w->tag);
                if (w->from_rooms && o < static_cast<int>(sizeof title))
                    o += std::snprintf(title + o, sizeof title - static_cast<std::size_t>(o), " · %s", tr(S::pl_from_rooms));
                const char *state = !std::strcmp(w->state, "reconnecting")              ? tr(S::vw_state_away)
                                    : host_menu::asks_seat(*w)                            ? tr(S::vw_state_asks_seat)
                                    : w->paused && !std::strcmp(w->pause, "host")         ? tr(S::vw_state_paused_host)
                                    : w->paused                                           ? tr(S::vw_state_paused)
                                    : w->talk                                             ? tr(S::vw_can_talk)
                                                                                          : "";
                vbuf[0] = 0;
                if (w->rtt_ms >= 0 && !w->paused)
                    std::snprintf(vbuf, sizeof vbuf, "%s%s%d ms", state, state[0] ? " · " : "", w->rtt_ms);
                else
                    std::snprintf(vbuf, sizeof vbuf, "%s", state);
                if (vbuf[0])
                    value = vbuf;
            }
            break;
        case Row::room_viewers:
            std::snprintf(title, sizeof title, "%s", tr(S::vw_set_max));
            if (d.viewers_max > 0)
                std::snprintf(vbuf, sizeof vbuf, "%d", d.viewers_max);
            else
                std::snprintf(vbuf, sizeof vbuf, "%s", tr(S::vw_nobody));
            value = vbuf;
            break;
        case Row::room_pause_all:
        {
            bool any_on = false;
            for (int k = 0; k < d.n_viewers; ++k)
                any_on = any_on || std::strcmp(d.viewers[k].pause, "host") != 0;
            std::snprintf(title, sizeof title, "%s", tr(any_on ? S::vw_pause_all : S::vw_resume_all));
            break;
        }
        case Row::room_take_all: std::snprintf(title, sizeof title, "%s", tr(S::take_all)); break;
        case Row::room_vis:
            std::snprintf(title, sizeof title, "%s", tr(S::set_vis));
            value = vis_text(d.room.vis);
            break;
        case Row::room_pw:
            std::snprintf(title, sizeof title, "%s", tr(S::set_password));
            value = tr(d.room.password ? S::pw_on : S::pw_none);
            break;
        case Row::sw_max:
            if (d.room.known)
            {
                std::snprintf(title, sizeof title, "%s", tr(S::set_size));
                std::snprintf(vbuf, sizeof vbuf, tr(S::size_val), d.max_players + 1);
            }
            else
            {
                std::snprintf(title, sizeof title, "%s", tr(S::host_sw_max));
                std::snprintf(vbuf, sizeof vbuf, "%d", d.max_players);
            }
            value = vbuf;
            break;
        case Row::room_ap_friends:
            std::snprintf(title, sizeof title, "%s", tr(S::set_ap_friends));
            value = tr(d.room.approve_friends ? S::on : S::off);
            break;
        case Row::room_ap_password:
            std::snprintf(title, sizeof title, "%s", tr(S::set_ap_password));
            value = tr(d.room.approve_password ? S::on : S::off);
            break;
        case Row::room_chat:
            std::snprintf(title, sizeof title, "%s", tr(S::set_chat));
            value = tr(!std::strcmp(d.room.chat, "on") ? S::chat_mode_on : !std::strcmp(d.room.chat, "quick") ? S::chat_mode_quick : S::chat_mode_off);
            break;
        case Row::room_voice:
            std::snprintf(title, sizeof title, "%s", tr(S::set_voice_mode));
            value = tr(!std::strcmp(d.room.voice, "open") ? S::voice_open : !std::strcmp(d.room.voice, "ptt") ? S::voice_ptt : S::voice_off);
            break;
        case Row::room_start_muted:
            std::snprintf(title, sizeof title, "%s", tr(S::set_start_muted));
            value = tr(d.room.start_muted ? S::on : S::off);
            break;
        case Row::room_mute_all:
        {
            bool any_unmuted = false;
            for (int k = 0; k < d.n_guests; ++k)
                any_unmuted = any_unmuted || !d.guests[k].muted_voice;
            std::snprintf(title, sizeof title, "%s", tr(any_unmuted ? S::mute_all : S::unmute_all));
            break;
        }
        case Row::room_lock:
            std::snprintf(title, sizeof title, "%s", tr(d.room.locked ? S::room_unlock : S::room_lock));
            break;
        case Row::room_blocked: std::snprintf(title, sizeof title, tr(S::room_blocked), d.room.n_blocked); break;
        case Row::room_name:
            std::snprintf(title, sizeof title, "%s", tr(S::set_room_name));
            value = d.room.name;
            break;
        case Row::hv_mic:
            std::snprintf(title, sizeof title, "%s", tr(S::ov_mic));
            value = tr(hv_mic_ ? S::on : S::off);
            std::snprintf(sbuf, sizeof sbuf, "%s", host_mic_line());
            sub = sbuf;
            break;
        case Row::hv_how:
            std::snprintf(title, sizeof title, "%s", tr(S::ov_how_talk));
            value = tr(settings_.voice_ptt ? S::talk_ptt : S::talk_open);
            break;
        case Row::hv_person:
            for (int k = 0; k < hv_talk_.st.n_people; ++k)
                if (hv_talk_.st.people[k].sid == r.id)
                {
                    const auto &pp = hv_talk_.st.people[k];
                    std::snprintf(title, sizeof title, "%s", pp.name[0] ? pp.name : tr(S::host_friend));
                    const int id = static_cast<int>(r.id);
                    if (hv_mixer_.muted(id))
                        std::snprintf(vbuf, sizeof vbuf, "%s", tr(S::ov_muted));
                    else
                        std::snprintf(vbuf, sizeof vbuf, tr(S::ov_volume), hv_mixer_.volume(id));
                    value = vbuf;
                    talking = pp.speaking || (id < 32 && (platform::voice_speaking() >> id & 1u));
                }
            break;
        case Row::chat_open:
            std::snprintf(title, sizeof title, "%s", tr(S::chat_title));
            if (host_chat_.unread())
            {
                std::snprintf(vbuf, sizeof vbuf, tr(S::chat_new), host_chat_.unread());
                value = vbuf;
            }
            break;
        case Row::room_ready:
            std::snprintf(title, sizeof title, "%s", tr(S::ready_check));
            if (d.room.ready_left_s >= 0 && d.room.ready_all)
                value = tr(S::ready_all);
            else if (d.room.ready_left_s >= 0)
            {
                std::snprintf(vbuf, sizeof vbuf, tr(S::ready_running), d.room.ready_n, d.room.ready_left_s);
                value = vbuf;
            }
            break;
        case Row::sw_block:
            std::snprintf(title, sizeof title, "%s", tr(S::host_sw_block));
            value = tr(d.block_system_buttons ? S::on : S::off);
            break;
        case Row::sw_seat:
            std::snprintf(title, sizeof title, "%s", tr(S::host_sw_seat));
            value = tr(d.stream_seat ? S::on : S::off);
            break;
        case Row::sw_invites:
            std::snprintf(title, sizeof title, "%s", tr(S::host_sw_invites));
            value = tr(!std::strcmp(d.invites, "wifi") ? S::wifi_only : S::anywhere);
            break;
        case Row::sw_awake:
            std::snprintf(title, sizeof title, "%s", tr(S::host_sw_awake));
            value = tr(!std::strcmp(d.keep_awake, "always") ? S::awake_always
                       : !std::strcmp(d.keep_awake, "transfers") ? S::awake_transfers
                                                                 : S::awake_off);
            break;
        case Row::pair: break;
        case Row::rp_enable:
            std::snprintf(title, sizeof title, "%s", tr(net::now_us() < rp_confirm_until_ ? S::host_rp_enable_confirm : S::host_rp_enable));
            break;
        case Row::rp_pin:
            std::snprintf(title, sizeof title, "%s", tr(!std::strcmp(hs.pin.state, "waiting") ? S::host_rp_pin_stop : S::host_rp_pin));
            break;
        case Row::tab_hint:
            std::snprintf(title, sizeof title, "%s",
                          tr(host_tab_ == 0 ? (d.playing ? S::host_together_closed : S::host_room_closed) : S::host_rp_setup));
            break;
        }
        if (r.kind == Row::tab_hint)
        {
            c.text_wrap(Font::small, kLeft + 10, y + 10, row_w - 20, title, col::muted);
            y += rh;
            continue;
        }
        const bool with_bars = r.kind == Row::guest && bars >= 0;
        draw_row(c, kLeft, y, row_w, rh - 10, s, title, sub, value, with_bars ? 80 : 0);
        if (r.kind == Row::ask || r.kind == Row::seat_ask || wait_user)
            c.circle(kLeft + 14, y + (rh - 10) / 2, 7, col::warn);
        if (talking)
            c.circle(kLeft + 14, y + (rh - 10) / 2, 7, col::good);
        if (with_bars)
        {
            // beside the value: left of it, or right of it in a right-to-left language
            const int vw = value ? Canvas::text_width(Font::body, value) : 0;
            const int bx = ui::i18n::right_to_left() ? kLeft + 32 + vw + 14 : kLeft + row_w - 32 - vw - 70;
            draw_bars(c, bx, y + (rh - 10) / 2 - 16, bars, false);
        }
        y += rh;
    }
    // Right: the Remote Play PIN while it is up, else the room's invite (code + QR).
    const int rx = 1330;
    const bool pin_up = !std::strcmp(hs.pin.state, "waiting") || !std::strcmp(hs.pin.state, "paired");
    if (pin_up)
    {
        c.text(Font::title, rx, 210, tr(S::host_rp_pin_title), col::text);
        if (!std::strcmp(hs.pin.state, "paired"))
            c.text_wrap(Font::body, rx, 290, 520, tr(S::host_rp_pin_paired), col::good);
        else
        {
            char shown[20];
            const std::size_t pl = std::strlen(hs.pin.pin);
            if (pl == 8)
                std::snprintf(shown, sizeof shown, "%.4s %.4s", hs.pin.pin, hs.pin.pin + 4);
            else
                std::snprintf(shown, sizeof shown, "%s", hs.pin.pin);
            c.text(Font::big, rx, 290, shown, col::text);
            std::snprintf(buf, sizeof buf, tr(S::host_rp_pin_text), hs.pin.seconds_left / 60, hs.pin.seconds_left % 60);
            c.text_wrap(Font::small, rx, 390, 520, buf, col::muted);
        }
    }
    else if (host_tab_ == 0 && d.together_open && d.has_invite)
    {
        c.text(Font::small, rx, 210, tr(S::host_code), col::muted);
        c.text(Font::big, rx, 240, d.code_display, col::text);
        // (the room keeps its room code while it is open: no time left to show; "New room code"
        // makes another)
        if (d.url[0])
        {
            static std::uint8_t qr[qrcodegen_BUFFER_LEN_MAX], tmp[qrcodegen_BUFFER_LEN_MAX];
            if (qrcodegen_encodeText(d.url, tmp, qr, qrcodegen_Ecc_MEDIUM, 1, 20, qrcodegen_Mask_AUTO, true))
            {
                const int size = qrcodegen_getSize(qr);
                const int module = (400 / (size + 4)) > 2 ? 400 / (size + 4) : 2;
                c.qr(qr, rx, 380, module);
                c.text(Font::small, rx, 380 + (size + 4) * module + 14,
                       tr(!std::strcmp(d.works, "anywhere") ? S::host_works_anywhere : S::host_works_wifi), col::muted);
            }
        }
        if (!d.n_guests)
            c.text_wrap(Font::small, rx, 880, 520, tr(host_menu::suggest_findable(d) ? S::room_none : S::host_no_guests), col::muted);
    }
    else if (host_tab_ == 0)
        c.text_wrap(Font::small, rx, 220, 520, tr(S::room_easier), col::muted);
    // what to press for the selected row
    const Row *r = n ? &rows[sel_] : nullptr;
    if (r && r->kind == Row::ask)
    {
        bool group = false, own = false;
        for (int k = 0; k < d.n_asks; ++k)
            if (d.asks[k].id == r->id && !d.asks[k].viewer)
                own = d.asks[k].own, group = !own && d.asks[k].group_size > 1;
        const int g[] = {G_CROSS, G_SQUARE, G_TRIANGLE, G_CIRCLE};
        const S l[] = {S::hint_allow, S::hint_deny, own ? S::hint_its_me : S::hint_allow_all, S::hint_back};
        if (group || own)
            draw_hints(c, g, l, 4);
        else
        {
            const int g2[] = {G_CROSS, G_SQUARE, G_L1R1, G_CIRCLE};
            const S l2[] = {S::hint_allow, S::hint_deny, S::hint_tabs, S::hint_back};
            draw_hints(c, g2, l2, 4);
        }
    }
    else if (r && r->kind == Row::seat_ask)
    {
        const int g[] = {G_CROSS, G_SQUARE, G_L1R1, G_CIRCLE};
        const S l[] = {S::vw_hint_give_seat, S::vw_hint_not_now, S::hint_tabs, S::hint_back};
        draw_hints(c, g, l, 4);
    }
    else if (r && r->kind == Row::hv_person)
    {
        const int g[] = {static_cast<int>(Canvas::Glyph::dpad), G_SQUARE, G_L1R1, G_CIRCLE};
        const S l[] = {S::hint_volume, S::hint_mute, S::hint_tabs, S::hint_back};
        draw_hints(c, g, l, 4);
    }
    else if (r && (r->kind == Row::guest || r->kind == Row::viewer))
    {
        const int g[] = {G_TRIANGLE, G_L1R1, G_CIRCLE};
        const S l[] = {r->kind == Row::viewer ? S::vw_hint_menu_host : S::hint_menu, S::hint_tabs, S::hint_back};
        draw_hints(c, g, l, 3);
    }
    else
    {
        const int g[] = {G_CROSS, G_L1R1, G_CIRCLE};
        const S l[] = {r && r->kind >= Row::sw_block && r->kind != Row::close && r->kind != Row::new_code &&
                               r->kind != Row::room_ready && r->kind != Row::room_pause_all &&
                               r->kind != Row::room_take_all && r->kind != Row::chat_open &&
                               r->kind != Row::host_start
                           ? S::hint_change
                           : S::hint_choose,
                       S::hint_tabs, S::hint_back};
        draw_hints(c, g, l, 3);
    }
    // What PS5Upload refused just now (the last action), else the note about games.
    if (v.last_error[0] && net::now_us() - v.last_error_us < 6000000)
    {
        const char *e = v.last_error;
        if (!std::strcmp(e, "slow_down"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::err_slow));
        else if (!std::strcmp(e, "nobody"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::err_nobody));
        else if (!std::strcmp(e, "running"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::err_ready_running));
        else if (!std::strcmp(e, "not_own"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::err_not_own));
        else if (!std::strcmp(e, "old_client"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::vw_err_old_client));
        else if (!std::strcmp(e, "no_viewers"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::vw_err_no_viewers));
        else if (!std::strcmp(e, "viewers_full"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::vw_places_full));
        else if (!std::strcmp(e, "not_free") || (!std::strcmp(e, "full") && d.n_viewers))
            std::snprintf(buf, sizeof buf, "%s", tr(S::vw_err_no_seat));
        else if (!std::strcmp(e, "no_viewer") || !std::strcmp(e, "no_guest"))
            std::snprintf(buf, sizeof buf, "%s", tr(S::vw_gone));
        else if (const char *ae = assign_error(e))
            std::snprintf(buf, sizeof buf, "%s", ae);
        else
            std::snprintf(buf, sizeof buf, tr(S::host_said_no), e);
        c.text(Font::small, kLeft, 940, buf, col::warn, 1700);
    }
    else if (const CompanionDoc::Guest *sg = r && r->kind == Row::guest ? guest_of(d, r->id) : nullptr;
             sg && guest_status(d, *sg, buf, sizeof buf))
        // the player under the cursor: their whole status line (the row may cut it short)
        c.text(Font::small, kLeft, 940, buf, col::text, 1700);
    else
        c.text(Font::small, kLeft, 940, tr(S::host_game_note), col::muted);
}

// ---- "Choose a user" (assign_list.hpp) ---------------------------------------------------------
namespace
{
// The list's rows: each user (only free ones take the cursor). Optional since Quick Play
// (13.1.12): with none free the player simply keeps playing as they are.
struct AssignRows
{
    assign::Option o[16];
    int n = 0; // users
    assign::Need need = assign::Need::none;
    int total() const noexcept
    {
        return n;
    }
    bool selectable(int i) const noexcept
    {
        return i < n && o[i].why == assign::Option::free;
    }
    std::uint32_t key(int i) const noexcept
    {
        return i >= n ? 0 : o[i].id;
    }
};

AssignRows assign_rows(const CompanionDoc &d, const CompanionDoc::Guest &g) noexcept
{
    AssignRows a;
    a.need = assign::offer(d, g);
    if (a.need == assign::Need::none || a.need == assign::Need::seating)
        return a;
    a.n = assign::options(d, g, a.o, 16);
    return a;
}
} // namespace

void App::open_assign(long long guest) noexcept
{
    assign_guest_ = guest;
    assign_user_ = 0;
    assign_picked_ = false;
    assign_read_us_ = 0; // the users read again at once
    go(Screen::assign);
}

void App::assign_frame(const CompanionView &v) noexcept
{
    if (screen_ != Screen::assign)
        return;
    // the channel went, or the player left: back to My room, which says so
    if (v.phase != CompanionView::paired || !assign::player_of(v.doc, assign_guest_))
        return back();
    // the PS5's users read again now and then while the list shows (someone signs in, a user is
    // taken by another player meanwhile)
    const std::uint64_t now = net::now_us();
    if (!assign_read_us_ || now - assign_read_us_ >= 5000000)
    {
        assign_read_us_ = now;
        host_->read_users();
    }
}

void App::input_assign(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return back();
    const CompanionDoc d = host_view().doc;
    const CompanionDoc::Guest *g = assign::player_of(d, assign_guest_);
    if (!g)
        return back();
    const AssignRows a = assign_rows(d, *g);
    const int n = a.total();
    bool any = false;
    for (int i = 0; i < n; ++i)
        any = any || a.selectable(i);
    if (!any)
    {
        // nothing to choose (given, being seated, nothing free): ✕ is done, like ○
        if (p & pad::kCross)
            back();
        return;
    }
    // the cursor on the row it was on, by user (a user signing in adds a row above it)
    int at = -1;
    for (int i = 0; i < n; ++i)
        if (a.selectable(i) && a.key(i) == assign_user_ && assign_picked_)
            at = i;
    if (at < 0)
    {
        if (assign_picked_)
            kept_lost_us_ = net::now_us(); // its user was taken or signed out: not this press
        const int first = assign::preselect(a.o, a.n, *g);
        at = first >= 0 ? first : 0; // the last time's user, else the first free
        assign_picked_ = true;
    }
    auto step = [&](int dir) {
        for (int k = 1; k <= n; ++k)
        {
            const int i = (at + dir * k + n * 2) % n;
            if (a.selectable(i))
                return i;
        }
        return at;
    };
    if (p & kUp)
        at = step(-1), platform::blip(platform::Blip::move);
    if (p & kDown)
        at = step(1), platform::blip(platform::Blip::move);
    assign_user_ = a.key(at);
    if (!(p & pad::kCross))
        return;
    if (stay::too_soon(kept_lost_us_, net::now_us()))
    {
        platform::blip(platform::Blip::bad);
        return;
    }
    if (!a.selectable(at))
        return;
    // the host's ✕ is the confirm: nothing is given before it. The screen then says "Giving…"
    // and "Alex plays as User1." as PS5Upload reports it.
    platform::blip(host_->assign(g->id, a.o[at].id) ? platform::Blip::choose : platform::Blip::bad);
}

void App::draw_assign(Canvas &c) noexcept
{
    const CompanionView v = host_view();
    const CompanionDoc &d = v.doc;
    const CompanionDoc::Guest *g = assign::player_of(d, assign_guest_);
    const char *who = g && g->name[0] ? g->name : tr(S::host_friend);
    draw_frame(c, tr(S::pm_give_user));
    if (!g)
        return;
    const AssignRows a = assign_rows(d, *g);
    char t[400];
    t[0] = 0;
    bool warn = false;
    switch (a.need)
    {
    case assign::Need::choose: std::snprintf(t, sizeof t, tr(S::as_pick_for), who); break;
    case assign::Need::no_free: std::snprintf(t, sizeof t, "%s", tr(S::as_none_free)); break;
    case assign::Need::signed_out:
        std::snprintf(t, sizeof t, tr(S::as_gone), g->user_name[0] ? g->user_name : "-", who), warn = true;
        break;
    case assign::Need::seating: std::snprintf(t, sizeof t, tr(S::as_seating), who); break;
    case assign::Need::host_unknown: std::snprintf(t, sizeof t, "%s", tr(S::as_err_host_unknown)), warn = true; break;
    case assign::Need::none:
        if (g->user_name[0])
            std::snprintf(t, sizeof t, tr(S::as_plays_as), who, g->user_name);
        break;
    }
    c.text_wrap(Font::body, kLeft, 180, 1500, t, warn ? col::warn : col::text);
    // the cursor's row (input_assign keeps it by user)
    const int n = a.total();
    int at = -1;
    for (int i = 0; i < n; ++i)
        if (a.selectable(i) && a.key(i) == assign_user_ && assign_picked_)
            at = i;
    if (at < 0 && n)
        at = assign::preselect(a.o, a.n, *g);
    // at most 7 rows show; the list scrolls with the cursor
    const int shown = 7, first = at >= shown ? at - shown + 1 : 0;
    for (int i = first; i < n && i < first + shown; ++i)
    {
        const int y = 300 + (i - first) * 86;
        const assign::Option &o = a.o[i];
        char r[160];
        if (o.why == assign::Option::playing)
            std::snprintf(r, sizeof r, tr(S::as_in_use), o.name, o.by[0] ? o.by : tr(S::host_friend));
        else if (o.why == assign::Option::signed_out)
            std::snprintf(r, sizeof r, tr(S::as_signed_out), o.name);
        else
            std::snprintf(r, sizeof r, "%s", o.name);
        if (o.why == assign::Option::free)
            draw_row(c, kLeft, y, 1100, 76, at == i, r, nullptr);
        else
        {
            // shown, not choosable: greyed, never under the cursor
            c.round_rect(kLeft, y, 1100, 76, 18, col::panel, 110);
            c.text(Font::body, kLeft + 32, y + (76 - ui::font_height(Font::body)) / 2, r, col::muted, 1036);
        }
    }
    // what PS5Upload refused just now
    if (v.last_error[0] && net::now_us() - v.last_error_us < 6000000)
    {
        char buf[200];
        if (const char *ae = assign_error(v.last_error))
            std::snprintf(buf, sizeof buf, "%s", ae);
        else
            std::snprintf(buf, sizeof buf, tr(S::host_said_no), v.last_error);
        c.text(Font::small, kLeft, 940, buf, col::warn, 1700);
    }
    const int gl[] = {G_CROSS, G_CIRCLE};
    const S l[] = {S::hint_choose, S::hint_back};
    draw_hints(c, gl, l, 2);
}

// ---- "Host a room" (host_start.hpp) --------------------------------------------------------------
namespace
{
bool hosting_busy(const CompanionView::Hosting &h) noexcept
{
    return !std::strcmp(h.stage, "asked") || !std::strcmp(h.stage, "helper") || !std::strcmp(h.stage, "starting") ||
           !std::strcmp(h.stage, "passcode") || !std::strcmp(h.stage, "room");
}

// Why a start did not go, in words (`err`: the engine's, play_app.rs `host`).
void hs_error_text(const char *err, const char *engine, char *buf, std::size_t cap) noexcept
{
    struct Word
    {
        const char *err;
        S s;
        bool named; // takes the engine's name
    };
    static const Word words[] = {
        {"no_credentials", S::hs_err_not_paired, true}, {"no_such_user", S::hs_err_no_user, false},
        {"busy_other", S::hs_err_busy_other, true},    {"busy_user", S::hs_err_busy_user, false},
        {"busy", S::hs_err_busy, false},                {"starting", S::hs_err_busy, false},
        {"in_use", S::hs_err_in_use, false},            {"held", S::hs_err_in_use, false},
        {"asleep", S::hs_err_asleep, false},            {"rp_off", S::hs_err_rp_off, false},
        {"public_needs_anywhere", S::hs_err_anywhere, false},
        {"password_short", S::pw_short, false},         {"timeout", S::hs_err_timeout, true},
        {"old_helper", S::hs_err_helper, false},        {"unreachable", S::hs_err_helper, false},
        // starting the helper first (13.1.20, play_app.rs `host` with start_helper)
        {"helper_no_loader", S::hs_err_helper_no_loader, false},
        {"helper_refused", S::hs_err_helper_refused, true},
        {"helper_failed", S::hs_err_helper_failed, false},
        {"helper_timeout", S::hs_err_helper_timeout, true},
    };
    for (const Word &w : words)
        if (!std::strcmp(err, w.err))
        {
            if (w.named)
                std::snprintf(buf, cap, tr(w.s), engine);
            else
                std::snprintf(buf, cap, "%s", tr(w.s));
            return;
        }
    std::snprintf(buf, cap, tr(S::hs_err_other), err[0] ? err : "?", engine);
}
} // namespace

int App::couch_users(const char **out, int cap) noexcept
{
    int n = 0;
    const char *me = platform::user_name();
    if (me && *me && n < cap)
        out[n++] = me;
    platform::LocalPad pads[platform::kLocalPads];
    platform::local_pads(pads);
    for (int i = 0; i < platform::kLocalPads && n < cap && n < 4; ++i)
        if (pads[i].user >= 0 && pads[i].name[0])
        {
            std::snprintf(hs_names_[n], sizeof hs_names_[n], "%s", pads[i].name);
            out[n] = hs_names_[n];
            ++n;
        }
    return n;
}

int App::hs_rows(const CompanionDoc &d, int *out) const noexcept
{
    int n = 0;
    out[n++] = hs_who;
    out[n++] = hs_players;
    if (d.viewers_max >= 0)
        out[n++] = hs_viewers; // a PS5Upload that knows viewers
    out[n++] = hs_pw;
    // a choice of who Remote Play signs in, before it starts
    if (!d.playing && d.n_rp_users > 1)
        out[n++] = hs_user;
    out[n++] = hs_go;
    return n;
}

void App::open_host_start() noexcept
{
    const CompanionDoc d = host_view().doc;
    hs_ = host_start::from_doc(d);
    hs_sel_ = 0;
    // viewers already on from the last room: what a viewer sees, said once on this PS5
    hs_note_ = hs_.viewers > 0 && !settings_.viewers_note;
    if (hs_note_)
    {
        settings_.viewers_note = true;
        save();
    }
    host_->host_forget();
    go(Screen::host_start);
    hs_sel_ = 0;
}

void App::send_host_start() noexcept
{
    const CompanionView v = host_view();
    const CompanionDoc &d = v.doc;
    if (!owner_here(d))
        return host_action_denied(d);
    if (hosting_busy(v.hosting))
    {
        platform::blip(platform::Blip::bad);
        return;
    }
    // Public: the notice, and the first time one confirm (as My room's "Make public")
    if (hs_.vis == 2)
    {
        if (!need_notice(static_cast<int>(notice::Need::public_room), Pending::host_start))
            return;
        if (!settings_.public_ok)
        {
            confirm_ = Confirm{};
            confirm_.act = Confirm::host_public;
            std::snprintf(confirm_.title, sizeof confirm_.title, "%s", tr(S::public_first));
            go(Screen::confirm);
            return;
        }
    }
    char b[420];
    const std::size_t n = host_start::intent(b, sizeof b, hs_, d.room.password);
    const bool sent = host_->host_start(b, n);
    std::memset(b, 0, sizeof b);
    log("app: host a room from the couch (%s, %d friends, %d watching, user %s): %s", host_start::vis_word(hs_.vis),
        hs_.players, hs_.viewers, hs_.user[0] ? "picked" : "default", sent ? "asked" : "not sent");
    platform::blip(sent ? platform::Blip::choose : platform::Blip::bad);
}

void App::host_start_frame(const CompanionView &v) noexcept
{
    if (screen_ != Screen::host_start)
        return;
    // The channel went (another computer, the socket dropped): back to the host screen, which says so.
    if (v.phase != CompanionView::paired)
        return back();
    if (!std::strcmp(v.hosting.stage, "open"))
    {
        // the room is open: My room shows it (and the password typed here is gone)
        host_->host_forget();
        std::memset(hs_.password, 0, sizeof hs_.password);
        back();
        host_tab_ = 0;
        host_sel_id_ = -1;
        std::snprintf(note_, sizeof note_, "%s", tr(S::hs_open));
        note_until_ = net::now_us() + 4000000;
    }
}

void App::input_host_start(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
    {
        std::memset(hs_.password, 0, sizeof hs_.password);
        return back();
    }
    const CompanionView v = host_view();
    const CompanionDoc &d = v.doc;
    int rows[8];
    const int n = hs_rows(d, rows);
    if (p & kUp)
        hs_sel_ = (hs_sel_ + n - 1) % n, platform::blip(platform::Blip::move);
    if (p & kDown)
        hs_sel_ = (hs_sel_ + 1) % n, platform::blip(platform::Blip::move);
    hs_sel_ = clampi(hs_sel_, 0, n - 1);
    const bool cross = p & pad::kCross, left = p & kLeftB, right = p & kRight;
    const int dir = left ? -1 : 1;
    if (!(cross || left || right || (p & pad::kSquare)))
        return;
    // nothing changes under a start on its way
    if (hosting_busy(v.hosting))
    {
        platform::blip(platform::Blip::bad);
        return;
    }
    switch (rows[hs_sel_])
    {
    case hs_who:
        if (cross || left || right)
            hs_.vis = hs_.vis == 2 ? 0 : 2, platform::blip(platform::Blip::move);
        break;
    case hs_players:
        if (cross || left || right)
            hs_.players = (hs_.players - 1 + 3 + dir) % 3 + 1, platform::blip(platform::Blip::move);
        break;
    case hs_viewers:
        if (cross || left || right)
        {
            hs_.viewers = (hs_.viewers + 17 + dir) % 17; // 0 to 16
            platform::blip(platform::Blip::move);
            // the first time anyone may watch: what a viewer sees, said once on this PS5 (and kept up
            // for this visit while viewers are on)
            if (hs_.viewers > 0 && !settings_.viewers_note)
            {
                settings_.viewers_note = true;
                hs_note_ = true;
                save();
            }
        }
        break;
    case hs_pw:
        if (cross)
        {
            platform::blip(platform::Blip::choose);
            open_keyboard(Kb::host_pw, tr(S::kb_title_newpw), "", 64, true);
        }
        else if (p & pad::kSquare)
        {
            // none (a room's old password is cleared at Start)
            std::memset(hs_.password, 0, sizeof hs_.password);
            hs_.pw = 2;
            platform::blip(platform::Blip::back);
        }
        break;
    case hs_user:
        if (cross || left || right)
        {
            host_start::pick_user(d, hs_, host_start::next_user(d, hs_, dir));
            platform::blip(platform::Blip::move);
        }
        break;
    case hs_go:
        if (cross)
            send_host_start();
        break;
    default: break;
    }
}

void App::draw_host_start(Canvas &c) noexcept
{
    const CompanionView v = host_view();
    const CompanionDoc &d = v.doc;
    draw_frame(c, tr(S::hs_title));
    const char *engine = d.engine_name[0] ? d.engine_name : engine_name_[0] ? engine_name_ : addr_;
    // (a shaped language's text is longer in bytes than it reads: each word is a run reference)
    char buf[2048];
    std::snprintf(buf, sizeof buf, tr(S::host_from), engine);
    c.text(Font::small, kLeft, kTop + 66, buf, col::muted);
    int rows[8];
    const int n = hs_rows(d, rows);
    hs_sel_ = clampi(hs_sel_, 0, n - 1);
    const char *rp_user = host_start::rp_user(d, hs_);
    int y = 200;
    for (int i = 0; i < n; ++i)
    {
        const bool s = hs_sel_ == i;
        char title[512], val[96];
        const char *sub = nullptr, *value = nullptr;
        title[0] = val[0] = 0;
        switch (rows[i])
        {
        case hs_who:
            std::snprintf(title, sizeof title, "%s", tr(S::hs_who));
            value = hs_.vis == 2 ? tr(S::vis_public) : tr(S::hs_who_code);
            // (a code-only room still shows in the rooms list, as a locked card: what it shows)
            sub = tr(hs_.vis == 2 ? S::vis_public_sub : S::vis_locked_sub);
            break;
        case hs_players:
            std::snprintf(title, sizeof title, "%s", tr(S::hs_players));
            std::snprintf(val, sizeof val, "%d", hs_.players);
            value = val;
            sub = tr(S::hs_players_sub); // "Players need a game with local multiplayer; others can watch."
            break;
        case hs_viewers:
            std::snprintf(title, sizeof title, "%s", tr(S::vw_set_max));
            if (hs_.viewers > 0)
                std::snprintf(val, sizeof val, "%d", hs_.viewers);
            else
                std::snprintf(val, sizeof val, "%s", tr(S::vw_nobody));
            value = val;
            break;
        case hs_pw:
            std::snprintf(title, sizeof title, "%s", tr(S::set_password));
            value = tr(hs_.pw == 1 ? S::hs_pw_set : hs_.pw == 0 && d.room.password ? S::hs_pw_kept : S::pw_none);
            break;
        case hs_user:
            std::snprintf(title, sizeof title, "%s", tr(S::hs_user));
            std::snprintf(val, sizeof val, "%s", rp_user[0] ? rp_user : "-");
            value = val;
            break;
        case hs_go:
            if (d.playing)
                std::snprintf(title, sizeof title, "%s", tr(S::hs_start));
            else
                std::snprintf(title, sizeof title, tr(S::hs_start_rp), engine);
            break;
        default: break;
        }
        const int h = sub ? 96 : 80;
        // wide: Start names the computer, and some languages say it at length
        draw_row(c, kLeft, y, 1500, h, s, title, sub, value);
        y += h + 12;
    }
    y += 10;
    // The second-user check: the user Remote Play would sign in plays on the couch.
    const char *couch[4];
    const int nc = couch_users(couch, 4);
    if (host_start::on_couch(rp_user, couch, nc))
    {
        const bool can_pick = !d.playing && host_start::other_user(d, couch, nc) >= 0;
        std::snprintf(buf, sizeof buf, tr(can_pick ? S::hs_same_user : S::hs_same_user_none), rp_user);
        y += c.text_wrap(Font::small, kLeft, y, 1500, buf, col::warn) + 12;
    }
    if (hs_note_ && hs_.viewers > 0)
        y += c.text_wrap(Font::small, kLeft, y, 1500, tr(S::hs_viewers_trust), col::warn) + 12;
    // how far a start got
    const auto &hs = v.hosting;
    buf[0] = 0;
    bool warn = false;
    if (!std::strcmp(hs.stage, "helper"))
        std::snprintf(buf, sizeof buf, "%s", tr(S::hs_helper));
    else if (!std::strcmp(hs.stage, "asked") || !std::strcmp(hs.stage, "starting"))
        std::snprintf(buf, sizeof buf, tr(d.playing ? S::hs_opening : S::hs_starting), engine);
    else if (!std::strcmp(hs.stage, "passcode"))
        std::snprintf(buf, sizeof buf, tr(S::hs_passcode), engine);
    else if (!std::strcmp(hs.stage, "room"))
        std::snprintf(buf, sizeof buf, "%s", tr(S::hs_opening));
    else if (!std::strcmp(hs.stage, "failed"))
        hs_error_text(hs.error, engine, buf, sizeof buf), warn = true;
    if (buf[0])
    {
        if (!warn)
        {
            const float t = static_cast<float>(net::now_us() % 1200000) / 1200000.0f;
            c.ring(kLeft + 24, y + 22, 18, 5, col::accent, t, 0.3f);
        }
        c.text_wrap(Font::body, warn ? kLeft : kLeft + 60, y, 1440, buf, warn ? col::warn : col::text);
    }
    const bool on_pw = rows[hs_sel_] == hs_pw;
    if (on_pw)
    {
        const int g[] = {G_CROSS, G_SQUARE, G_CIRCLE};
        const S l[] = {S::hint_type, S::hint_clear, S::hint_back};
        draw_hints(c, g, l, 3);
    }
    else if (rows[hs_sel_] == hs_go)
    {
        const int g[] = {G_CROSS, G_CIRCLE};
        const S l[] = {!std::strcmp(hs.stage, "failed") ? S::hint_retry : S::hint_choose, S::hint_back};
        draw_hints(c, g, l, 2);
    }
    else
    {
        const int g[] = {static_cast<int>(Canvas::Glyph::dpad), G_CIRCLE};
        const S l[] = {S::hint_change, S::hint_back};
        draw_hints(c, g, l, 2);
    }
}
} // namespace play
