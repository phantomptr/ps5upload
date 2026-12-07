// PS5Upload Play - the room while playing (docs/ROOMS.md, the Play Rooms design's 7.3, 7A):
// chat lines over the picture (the last 3, fading after 6 s), the unread count, who is talking,
// the mic's state, and the Room menu (TOUCHPAD + □, or OPTIONS + TOUCHPAD then △): your ping and the host's
// PS5 link, quick messages, a typed line, the mic and how you talk, the game's sound while others
// talk, each person's volume and mute, the rules, and leaving. While the menu is open the
// controller is the menu's; the game gets "nothing pressed".
// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include "../core/notice.hpp"
#include "log.hpp"
#include "platform.hpp"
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

constexpr std::uint32_t kUp = pad::kUp, kDown = pad::kDown, kLeftB = pad::kLeft, kRight = pad::kRight;
constexpr int kQuickCells = chat::kQuick; // a 4 x 4 grid first
enum Row : int
{
    r_type = kQuickCells,
    r_mic,
    r_talk,
    r_duck,
    r_show_chat,
    r_people, // then one row per other person
};
// The rows after the people: Controller help, Rules, Leave room (13.1.12 added the first; the
// cursor kept by ov_sync was clamped short of Leave room while this said 2).
constexpr int kTailRows = 3;

// A straight-alpha panel on the overlay layer.
void panel(Canvas &l, int x, int y, int w, int h, std::uint32_t c, unsigned a) noexcept
{
    for (int yy = y < 0 ? 0 : y; yy < y + h && yy < ui::kH; ++yy)
        for (int xx = x < 0 ? 0 : x; xx < x + w && xx < ui::kW; ++xx)
            l.pixels()[yy * ui::kW + xx] = (c & 0xffffffu) | (a << 24);
}

// The others in the room as voice knows them: the engine's `people` (speaker ids, host = 0), else
// the room push's players.
struct Other
{
    int id = -1;
    const char *name = "";
    bool speaking = false;
};
int others(const rooms::RoomState &rs, Other *out, int cap) noexcept
{
    int n = 0;
    if (rs.n_people)
    {
        for (int i = 0; i < rs.n_people && n < cap; ++i)
            if (rs.people[i].sid >= 0 && rs.people[i].sid != rs.you_sid)
                out[n++] = Other{rs.people[i].sid, rs.people[i].name, rs.people[i].speaking};
        return n;
    }
    for (int i = 0; i < rs.n_players && n < cap; ++i)
        if (!rs.players[i].you && rs.players[i].id >= 0)
            out[n++] = Other{rs.players[i].id, rs.players[i].name, rs.players[i].speaking};
    return n;
}

// The Room menu's "Ask for a seat" row as it is now (core/role.hpp): the room push says whether a
// player's seat is free.
role::SeatRowState seat_state(const GuestView &v) noexcept
{
    const rooms::RoomState &rs = v.room;
    const int free = rs.known && rs.size > 0 ? (rs.n_players < rs.size ? 1 : 0) : -1;
    return role::seat_row(v.seat, v.role, v.engine_viewers, free, net::now_us());
}

const char *mic_line(const char *why) noexcept
{
    if (!*why)
        return tr(S::mic_sending);
    if (!std::strcmp(why, "hold"))
        return tr(S::mic_hold);
    if (!std::strcmp(why, "no_mic"))
        return tr(S::mic_no_mic);
    if (!std::strcmp(why, "mic_muted"))
        return tr(S::mic_muted_sys);
    if (!std::strcmp(why, "muted"))
        return tr(S::mic_host_muted);
    if (!std::strcmp(why, "room_off"))
        return tr(S::mic_room_off);
    if (!std::strcmp(why, "paused"))
        return tr(S::mic_paused);
    return tr(S::mic_off);
}
} // namespace

void App::voice_tick(const GuestView &v) noexcept
{
    const rooms::RoomState &rs = v.room;
    // Hold TOUCHPAD + R1 to talk (both consoles). Create talks too while the guest's PS & Create
    // are kept from the game (always for people from Rooms): it never reaches the game then (7A.3).
    const bool create_talks = platform::kTalkButton && v.block_system;
    platform::ptt_on_create(mic_on_ && create_talks);
    voice::Allow a;
    a.mic_on = mic_on_;
    // "Mic on/off" (the default): speech only goes, through the gate - never silence. No headset
    // needed (the console has no echo cancelling; the gate keeps the room quiet between words).
    const platform::MicState ms = fake_.on ? platform::MicState{} : platform::mic_state();
    a.mode = settings_.voice_ptt ? voice::Mode::ptt : voice::Mode::open;
    a.talk_held = mic_on_ && talk_held_;
    a.room = rs.voice;
    a.host_muted = rs.muted_voice;
    a.paused = rs.paused[0] != 0;
    a.in_front = was_front_;
    a.silent = ms.silent;
    a.kbps = rs.comms_known ? rs.kbps : 24;
    a.frame_ms = rs.frame_ms;
    platform::voice_allow(a);
    if (const char *edge = ptt_.update(a.talk_held && mic_on_))
        guest_->send_mic(edge);
    platform::voice_duck(settings_.duck);
}

void App::say_over_game(const char *words, std::uint64_t us) noexcept
{
    std::snprintf(note_, sizeof note_, "%s", words);
    note_until_ = net::now_us() + us;
    ov_note_until_ = note_until_;
    dirty_ = true;
}

bool App::mic_switch(bool on, bool say) noexcept
{
    const GuestView v = guest_view();
    if (on == mic_on_)
        return false;
    if (on && v.role.viewer() && !v.role.talk)
    {
        // watching: no mic unless the host lets this viewer talk
        say_over_game(tr(S::vw_mic_no), 4000000);
        platform::blip(platform::Blip::bad);
        return false;
    }
    if (on && !need_notice(static_cast<int>(notice::Need::voice), Pending::mic))
        return false;
    mic_on_ = on;
    guest_->send_mic(on ? "on" : "off");
    platform::blip(platform::Blip::choose);
    if (say)
        say_over_game(tr(on ? (settings_.voice_ptt ? S::mic_on_ptt : S::mic_on_note) : S::mic_off), 2500000);
    return true;
}

// ---- the host's own room voice on the TV (13.1.13) ----
void App::host_voice_frame(bool hosting, const CompanionView &hv, std::uint64_t now) noexcept
{
    const CompanionDoc &d = hv.doc;
    // On a hosting screen of an open room whose voice is on, from a PS5Upload that takes it.
    const bool want = hosting && !fake_.on && hv.phase == CompanionView::paired && d.host_voice && d.together_open &&
                      d.room.known && d.room.voice[0] && std::strcmp(d.room.voice, "off") != 0;
    if (want != hv_on_)
    {
        hv_on_ = want;
        if (want)
        {
            // the notice accepted on this PS5 goes with it (the engine takes no voice before it)
            host_->voice_link(true, settings_.notice);
            platform::host_voice(host_);
            // the mic was switched on meanwhile (the notice just accepted): the engine hears it now
            if (hv_mic_)
                host_->room_mic("on");
            log("app: the host's room voice on");
        }
        else
        {
            host_->voice_link(false, 0);
            platform::host_voice(nullptr);
            hv_mic_ = hv_talk_turned_on_ = hv_engine_mic_ = false;
            hv_from_[0] = 0;
            hv_ptt_.update(false);
            hv_talk_ = Companion::Talk{};
            hv_why_ = "off";
            voice::Allow off;
            platform::voice_allow(off);
            log("app: the host's room voice off");
        }
        dirty_ = true;
    }
    if (!hv_on_)
        return;
    if (host_->talk_rev() != hv_rev_)
    {
        hv_rev_ = host_->talk_rev();
        hv_talk_ = host_->talk();
        // One host voice at a time: PS5Upload on the computer turned the host's mic on there.
        if (std::strcmp(hv_talk_.mic_from, hv_from_) != 0)
        {
            if (hv_mic_ && !std::strcmp(hv_talk_.mic_from, "page"))
            {
                hv_mic_ = hv_talk_turned_on_ = false;
                hv_note_ = tr(S::hv_mic_moved);
                hv_note_until_ = now + 6000000;
            }
            std::snprintf(hv_from_, sizeof hv_from_, "%s", hv_talk_.mic_from);
        }
        // The engine turned it off (the room's voice off, the socket came back): off here too.
        if (hv_engine_mic_ && !hv_talk_.st.mic_on && hv_mic_)
            hv_mic_ = hv_talk_turned_on_ = false;
        hv_engine_mic_ = hv_talk_.st.mic_on;
        // this TV's volumes and mutes for whoever speaks now
        for (int i = 0; i < hv_talk_.st.n_people; ++i)
        {
            const int id = hv_talk_.st.people[i].sid;
            if (id >= 0)
                platform::voice_volume(id, hv_mixer_.volume(id), hv_mixer_.muted(id));
        }
        dirty_ = true;
    }
    // Hold TOUCHPAD + R1: talking (with the mic off, it is on while held, and off again after).
    const bool talk = (hv_held_ & pad::kTouchpad) && (hv_held_ & pad::kR1);
    if (talk && !hv_talk_held_ && !hv_mic_)
        hv_talk_turned_on_ = host_mic_switch(true);
    if (!talk && hv_talk_held_ && hv_talk_turned_on_)
    {
        hv_talk_turned_on_ = false;
        host_mic_switch(false);
    }
    hv_talk_held_ = talk;
    const platform::MicState ms = platform::mic_state();
    const rooms::RoomState &rs = hv_talk_.st;
    voice::Allow a;
    a.mic_on = hv_mic_;
    a.mode = settings_.voice_ptt ? voice::Mode::ptt : voice::Mode::open;
    a.talk_held = hv_mic_ && talk;
    a.room = d.room.voice;
    a.paused = rs.paused[0] != 0;
    a.in_front = was_front_;
    a.silent = ms.silent;
    a.kbps = rs.comms_known ? rs.kbps : 24;
    a.frame_ms = rs.frame_ms;
    platform::voice_allow(a);
    const char *why = voice::why_not(a);
    if (std::strcmp(why, hv_why_) != 0)
        dirty_ = true;
    hv_why_ = why;
    if (const char *edge = hv_ptt_.update(a.talk_held))
        host_->room_mic(edge);
    platform::voice_duck(settings_.duck);
}

bool App::host_mic_switch(bool on) noexcept
{
    if (!hv_on_ || on == hv_mic_)
        return false;
    if (on && !need_notice(static_cast<int>(notice::Need::voice), Pending::host_mic))
        return false;
    hv_mic_ = on;
    host_->room_mic(on ? "on" : "off");
    platform::blip(platform::Blip::choose);
    hv_note_ = tr(on ? (settings_.voice_ptt ? S::mic_on_ptt : S::mic_on_note) : S::mic_off);
    hv_note_until_ = net::now_us() + 2500000;
    dirty_ = true;
    return true;
}

const char *App::host_mic_line() const noexcept
{
    if (hv_note_until_ && net::now_us() < hv_note_until_)
        return hv_note_;
    if (!hv_mic_)
        return tr(S::hv_voice_note);
    // the app behind the home screen: nothing goes (the system may have the mic)
    if (!std::strcmp(hv_why_, "behind"))
        return tr(S::mic_off);
    return mic_line(hv_why_);
}

bool App::ov_sync(const rooms::RoomState &rs, bool keep) noexcept
{
    Other people[8];
    int ids[8];
    const int np = others(rs, people, 8);
    for (int i = 0; i < np; ++i)
        ids[i] = people[i].id;
    // the engine's `people` and the room push's players number people differently
    const int source = rs.n_people ? 1 : 0;
    bool lost = false;
    if (keep)
    {
        const int at = stay::resolve(ov_cur_, ov_sel_, r_people, ids, np, kTailRows, source, &lost);
        if (at != ov_sel_)
            ov_sel_ = at, dirty_ = true;
    }
    ov_cur_ = stay::mark(ov_sel_, r_people, ids, np, source);
    return lost;
}

void App::overlay_frame(std::uint64_t now) noexcept
{
    (void)now;
    const GuestView v = guest_view();
    if (ov_open_)
        ov_sync(v.room, true); // someone came or went: the cursor stays on who it was on
    if (v.chat_rev != ov_chat_rev_)
    {
        ov_chat_rev_ = v.chat_rev;
        guest_->chat_copy(ov_chat_);
        dirty_ = true;
    }
    // The notice accepted on this PS5 reaches the engine once per join (API.md: nobody sends or
    // gets chat or voice before that).
    const rooms::RoomState &rs = v.room;
    if (rs.comms_known && !rs.accepted && rs.notice_ver > 0 && settings_.notice >= rs.notice_ver && !notice_sent_)
        notice_sent_ = guest_->send_notice(settings_.notice);
    if (rs.refused_rev != refused_seen_)
    {
        refused_seen_ = rs.refused_rev;
        const char *w = rs.refused_why;
        if (!std::strcmp(w, "notice"))
        {
            notice_sent_ = false;
            if (settings_.notice < rs.notice_ver)
            {
                ov_open_ = false;
                pending_ = Pending::none;
                go(Screen::notice);
            }
        }
        else
        {
            const bool voice_side = !std::strcmp(rs.refused_what, "voice") || !std::strcmp(rs.refused_what, "mic");
            S s = S::chat_off;
            if (!std::strcmp(w, "off"))
                s = voice_side ? S::mic_room_off : S::chat_off;
            else if (!std::strcmp(w, "quick_only"))
                s = S::chat_quick_only;
            else if (!std::strcmp(w, "muted"))
                s = voice_side ? S::mic_host_muted : S::chat_muted;
            else if (!std::strcmp(w, "slow_down"))
                s = S::chat_slow;
            else if (!std::strcmp(w, "too_long") || !std::strcmp(w, "empty"))
                s = S::chat_too_long;
            else if (!std::strcmp(w, "ptt_only"))
                s = S::voice_ptt_only;
            else if (!std::strcmp(w, "mic_off"))
                s = S::mic_off;
            else if (!std::strcmp(w, "poor"))
                s = S::mic_paused;
            else if (!std::strcmp(w, "viewer"))
                s = S::vw_mic_no; // watching: the mic is theirs only when the host lets them talk
            else
                s = voice_side ? S::mic_off : S::chat_off;
            std::snprintf(note_, sizeof note_, "%s", tr(s));
            note_until_ = net::now_us() + 3000000;
            ov_note_until_ = note_until_;
        }
    }
    if (rs.ready_rev != ready_rev_seen_)
    {
        // a new ready check: ask again (the answer before was for the last one)
        ready_rev_seen_ = rs.ready_rev;
        ready_sent_ = false;
        dirty_ = true;
        platform::blip(platform::Blip::choose);
    }
    // The host's engine answered an ask for a seat: said once, in words.
    if (v.seat.rev == 0)
        seat_rev_seen_ = 0; // a new join
    else if (v.seat.rev != seat_rev_seen_)
    {
        seat_rev_seen_ = v.seat.rev;
        const role::SeatAsk &a = v.seat;
        S s = S::vw_seat_asked;
        bool say = true;
        if (a.said == role::SeatAsk::Said::full)
            s = S::vw_seat_none;
        else if (!std::strcmp(a.why, "not_now"))
            s = S::vw_seat_not_now;
        else if (a.said == role::SeatAsk::Said::wait)
            s = S::vw_seat_wait;
        else if (a.said != role::SeatAsk::Said::ok)
            say = false;
        if (say)
        {
            if (s == S::vw_seat_wait)
                std::snprintf(note_, sizeof note_, tr(s), a.retry_s);
            else
                std::snprintf(note_, sizeof note_, "%s", tr(s));
            note_until_ = net::now_us() + 4000000;
            ov_note_until_ = note_until_;
            platform::blip(a.said == role::SeatAsk::Said::ok ? platform::Blip::choose : platform::Blip::bad);
        }
        dirty_ = true;
    }
    // the row's countdown ("Ask again in N s") and its end
    if (ov_open_)
    {
        const role::SeatRowState st = seat_state(v);
        const int key = static_cast<int>(st.row) * 1000 + st.left_s;
        if (key != ov_seat_key_)
            ov_seat_key_ = key, dirty_ = true;
    }
    voice_tick(v);
}

void App::say_ready() noexcept
{
    // One TV, everyone in front of it: the answer goes for every player of this PS5.
    bool sent = guest_->send_ready();
    for (int i = 0; i < platform::kLocalPads; ++i)
        if (seat_[i] && seat_user_[i] >= 0)
            sent = seat_[i]->send_ready() || sent;
    ready_sent_ = sent;
    platform::blip(sent ? platform::Blip::choose : platform::Blip::bad);
    if (sent)
    {
        std::snprintf(note_, sizeof note_, "%s", tr(S::ready_sent));
        note_until_ = net::now_us() + 3000000;
        ov_note_until_ = note_until_;
    }
}

void App::input_overlay(std::uint32_t p) noexcept
{
    const GuestView v = guest_view();
    const rooms::RoomState &rs = v.room;
    Other people[8];
    const int np = others(rs, people, 8);
    const int n = r_people + np + kTailRows; // + Controller help, Rules, Leave
    const int r_help = r_people + np, r_rules = r_help + 1, r_leave = r_rules + 1;
    // "Ask for a seat" while watching (where the host's engine takes the ask): a row above the
    // quick messages, as "I'm ready" is for a player
    const role::SeatRowState seat = seat_state(v);
    // The row is found again by who it was on, in the list as it is now. When that person is
    // gone the cursor lands on another row: this press does nothing to whoever is there.
    const bool lost = ov_sync(rs, true);
    if (p & (pad::kCircle | pad::kOptions))
    {
        ov_open_ = false;
        platform::blip(platform::Blip::back);
        guest_->chat_read();
        return;
    }
    const bool ready_row = ready_pending(rs);
    if (ov_sel_ == kOvReady && !ready_row)
        ov_sel_ = 0;
    if (ov_sel_ == kOvReady)
    {
        if (p & pad::kCross)
        {
            say_ready();
            ov_open_ = false; // back to the game
            return;
        }
        if (p & kDown)
            ov_sel_ = 0, platform::blip(platform::Blip::move);
        else if (p & kUp)
            ov_sel_ = r_leave, platform::blip(platform::Blip::move);
        return;
    }
    const bool seat_row = !ready_row && seat.row != role::SeatRow::hidden;
    if (ov_sel_ == kOvSeat && !seat_row)
        ov_sel_ = 0; // seated now (or the engine said there is nothing to ask)
    if (ov_sel_ == kOvSeat)
    {
        // A viewer opened the menu with ✕ a moment ago: a second press on its way is not an ask.
        if ((p & pad::kCross) && net::now_us() - ov_opened_us_ >= 500000)
        {
            // greyed while no seat is free, the host sees the ask already, or the engine said to wait
            const bool sent = seat.can_press() && guest_->ask_seat();
            if (!sent && seat.row == role::SeatRow::wait)
            {
                std::snprintf(note_, sizeof note_, tr(S::vw_seat_wait), seat.left_s);
                note_until_ = net::now_us() + 3000000;
                ov_note_until_ = note_until_;
            }
            platform::blip(sent ? platform::Blip::choose : platform::Blip::bad);
            return;
        }
        if (p & kDown)
            ov_sel_ = 0, platform::blip(platform::Blip::move);
        else if (p & kUp)
            ov_sel_ = r_leave, platform::blip(platform::Blip::move);
        return;
    }
    if (p & (kUp | kDown | kLeftB | kRight))
        ov_leave_until_ = 0; // moved away: "Leave room" asks again
    // the quick grid: 4 x 4, then the rows below
    if (ov_sel_ < kQuickCells)
    {
        if (p & kLeftB)
            ov_sel_ = ov_sel_ % 4 ? ov_sel_ - 1 : ov_sel_ + 3;
        if (p & kRight)
            ov_sel_ = ov_sel_ % 4 == 3 ? ov_sel_ - 3 : ov_sel_ + 1;
        if (p & kUp)
            ov_sel_ = ov_sel_ < 4 ? (ready_row ? kOvReady : seat_row ? kOvSeat : r_leave) : ov_sel_ - 4;
        else if (p & kDown)
            ov_sel_ = ov_sel_ + 4 >= kQuickCells ? r_type : ov_sel_ + 4;
    }
    else
    {
        if (p & kUp)
            ov_sel_ = ov_sel_ == r_type ? kQuickCells - 4 : ov_sel_ - 1;
        else if (p & kDown)
            ov_sel_ = ov_sel_ + 1 >= n ? (ready_row ? kOvReady : seat_row ? kOvSeat : 0) : ov_sel_ + 1;
    }
    if (p & (kUp | kDown | kLeftB | kRight))
        platform::blip(platform::Blip::move);
    ov_sync(rs, false); // what the cursor is on now
    // A viewer opened the menu with ✕ a moment ago: a second press already on its way is not a
    // choice (it would send the quick message under the cursor).
    const bool too_soon = v.role.viewer() && net::now_us() - ov_opened_us_ < 500000;
    const bool cross = (p & pad::kCross) && !too_soon, left = p & kLeftB, right = p & kRight;
    if (ov_sel_ < kQuickCells)
    {
        if (!cross)
            return;
        if (!std::strcmp(rs.chat, "off") || rs.muted_chat)
        {
            platform::blip(platform::Blip::bad);
            return;
        }
        if (!need_notice(static_cast<int>(notice::Need::chat), Pending::none))
            return;
        const bool sent = guest_->send_quick(ov_sel_ + 1);
        platform::blip(sent ? platform::Blip::choose : platform::Blip::bad);
        return;
    }
    switch (ov_sel_)
    {
    case r_type:
        if (cross)
        {
            if (strcmp(rs.chat, "text") != 0 && strcmp(rs.chat, "on") != 0)
            {
                std::snprintf(note_, sizeof note_, "%s", tr(S::chat_quick_only));
                note_until_ = net::now_us() + 3000000;
                platform::blip(platform::Blip::bad);
                break;
            }
            if (!need_notice(static_cast<int>(notice::Need::chat), Pending::chat))
                break;
            chat_open(false); // the chat over the game, as TOUCHPAD + △ opens it
        }
        break;
    case r_mic:
        if (cross || left || right)
            mic_switch(!mic_on_, false);
        break;
    case r_talk:
        if (cross || left || right)
        {
            // "Mic on/off" (speech only) or "Push to talk" (hold TOUCHPAD + R1)
            settings_.voice_ptt = !settings_.voice_ptt;
            save();
            platform::blip(platform::Blip::choose);
        }
        break;
    case r_duck:
        if (cross || left || right)
        {
            settings_.duck = (settings_.duck + (left ? 2 : 1)) % 3;
            save();
            platform::blip(platform::Blip::choose);
        }
        break;
    case r_show_chat:
        if (cross || left || right)
        {
            settings_.show_chat = !settings_.show_chat;
            save();
            platform::blip(platform::Blip::choose);
        }
        break;
    default:
        if (ov_sel_ == r_help && cross)
        {
            // "Your controller here" again (closes with ✕ or ○)
            ov_open_ = false;
            pad_help_open_ = true;
            platform::blip(platform::Blip::choose);
        }
        else if (ov_sel_ == r_rules && cross)
        {
            ov_open_ = false;
            pending_ = Pending::none;
            go(Screen::notice);
        }
        else if (ov_sel_ == r_leave && cross)
        {
            // Leaving ends this game for this PS5: a second ✕ says so (Up from the top wraps here).
            const std::uint64_t t = net::now_us();
            if (t > ov_leave_until_)
            {
                ov_leave_until_ = t + 4000000;
                platform::blip(platform::Blip::choose);
                break;
            }
            ov_leave_until_ = 0;
            ov_open_ = false;
            log("app: leave from the Room menu");
            leave_game();
        }
        else if (!lost && ov_sel_ >= r_people && ov_sel_ < r_help)
        {
            // a person: ←/→ volume (10 % steps, 0-200), □ mute (for you only), △ tell the host
            const int id = people[ov_sel_ - r_people].id;
            if (p & pad::kTriangle)
            {
                const bool sent = guest_->send_flag(id);
                if (sent)
                {
                    std::snprintf(note_, sizeof note_, tr(S::flag_sent), people[ov_sel_ - r_people].name);
                    note_until_ = net::now_us() + 3000000;
                }
                platform::blip(sent ? platform::Blip::choose : platform::Blip::bad);
            }
            if (left || right)
            {
                mixer_.set_volume(id, mixer_.volume(id) + (left ? -10 : 10));
                platform::voice_volume(id, mixer_.volume(id), mixer_.muted(id));
                platform::blip(platform::Blip::move);
            }
            if (p & pad::kSquare)
            {
                mixer_.set_muted(id, !mixer_.muted(id));
                platform::voice_volume(id, mixer_.volume(id), mixer_.muted(id));
                platform::blip(platform::Blip::choose);
            }
        }
        break;
    }
}

int App::draw_chat_lines(Canvas &l, const GuestView &v, std::uint64_t now) noexcept
{
    // Bottom-left: the newest lines (at most 3), each fading after 6 s; nothing while hidden.
    if (!settings_.show_chat || ov_open_ || cp_.open)
        return 0;
    const chat::Line *lines[3];
    const chat::Log &log_ = fake_.on ? fake_.chat : ov_chat_;
    const int k = log_.recent(lines, 3, fake_.on ? log_.at(log_.size() - 1).at_us + 1000 : now);
    if (!k)
        return 0;
    const bool hide = settings_.hide_rude == 1 || (settings_.hide_rude == -1 && !std::strcmp(v.room.chat, "quick"));
    const int lh = 52, h = k * lh + 24;
    const int y0 = ui::kH - h - 40;
    for (int i = 0; i < k; ++i)
    {
        char text[700], shown[700];
        const chat::Line &ln = *lines[i];
        if (ln.quick)
            std::snprintf(text, sizeof text, "%s", quick_text(ln.quick));
        else
            chat::for_display(ln.text, text, sizeof text, hide);
        std::snprintf(shown, sizeof shown, tr(S::chat_line), ln.from[0] ? ln.from : tr(S::host_friend), text);
        if (ln.times > 1)
        {
            const std::size_t o = std::strlen(shown);
            std::snprintf(shown + o, sizeof shown - o, " ×%d", ln.times);
        }
        const int w = Canvas::text_width(Font::body, shown) + 40;
        const int y = y0 + 12 + i * lh;
        panel(l, 40, y, w > 1100 ? 1100 : w, lh - 6, col::panel, 200);
        l.text(Font::body, 60, y + (lh - 6 - ui::font_height(Font::body)) / 2, shown, ln.mine ? col::muted : col::text, 1060);
    }
    return h + 40;
}

int App::draw_overlay(Canvas &l, const GuestView &v, std::uint64_t now) noexcept
{
    (void)now;
    const rooms::RoomState &rs = v.room;
    // Top left: who is talking; top right (under the way chip): unread and the mic.
    int used = 0;
    {
        int x = 40;
        if (v.role.viewer())
        {
            // watching: a small label, always there (no player's seat, no controller in the game)
            const char *label = tr(S::vw_label);
            const int w = Canvas::text_width(Font::small, label) + 40;
            panel(l, x, 34, w, 48, col::panel, 215);
            l.text(Font::small, x + 20, 34 + (48 - ui::font_height(Font::small)) / 2, label, col::text);
            x += w + 12;
            used = 100;
        }
        Other who[8];
        const int nw = others(rs, who, 8);
        const std::uint32_t heard = fake_.on ? 0u : platform::voice_speaking();
        for (int i = 0; i < nw; ++i)
        {
            const bool talking = who[i].speaking || (who[i].id < 32 && (heard >> who[i].id & 1u));
            if (!talking)
                continue;
            const int w = Canvas::text_width(Font::small, who[i].name) + 64;
            panel(l, x, 34, w, 48, col::panel, 215);
            // a speaking ring
            for (int yy = 46; yy < 70; ++yy)
                for (int xx = x + 14; xx < x + 38; ++xx)
                {
                    const int dx = xx - (x + 26), dy = yy - 58;
                    if (dx * dx + dy * dy <= 121 && dx * dx + dy * dy >= 49)
                        l.pixels()[yy * ui::kW + xx] = (col::good & 0xffffffu) | (255u << 24);
                }
            l.text(Font::small, x + 46, 34 + (48 - ui::font_height(Font::small)) / 2, who[i].name, col::text);
            x += w + 12;
            used = 100;
        }
        char line[160] = {};
        if (v.chat_unread && !ov_open_ && !cp_.open)
            std::snprintf(line, sizeof line, tr(S::chat_new), v.chat_unread);
        if (seat_toast_until_ && net::now_us() < seat_toast_until_)
        {
            const std::size_t o = std::strlen(line);
            std::snprintf(line + o, sizeof line - o, "%s%s", o ? " · " : "", seat_toast_);
        }
        if (mic_on_)
        {
            const platform::MicState ms = fake_.on ? platform::MicState{} : platform::mic_state();
            voice::Allow a;
            a.mic_on = true;
            a.mode = settings_.voice_ptt ? voice::Mode::ptt : voice::Mode::open;
            a.talk_held = ptt_.held();
            a.room = rs.voice;
            a.host_muted = rs.muted_voice;
            a.paused = rs.paused[0] != 0;
            a.silent = fake_.on ? 0 : ms.silent;
            const std::size_t o = std::strlen(line);
            std::snprintf(line + o, sizeof line - o, "%s%s", o ? " · " : "", mic_line(voice::why_not(a)));
        }
        if (line[0])
        {
            const int w = Canvas::text_width(Font::small, line) + 48;
            panel(l, ui::kW - w - 40, 96, w, 48, col::panel, 215);
            l.text(Font::small, ui::kW - w - 16, 96 + (48 - ui::font_height(Font::small)) / 2, line, col::text);
            used = 160;
        }
        // The host's ready check, top centre, until this PS5 answers (in the Room menu).
        if (ready_pending(rs) && !ov_open_)
        {
            char rb[220];
            std::snprintf(rb, sizeof rb, tr(S::ready_banner), rs.ready_left_s);
            const int w = Canvas::text_width(Font::body, rb) + 56;
            const int bx = (ui::kW - (w > 1500 ? 1500 : w)) / 2;
            panel(l, bx, 30, w > 1500 ? 1500 : w, 60, col::accent, 235);
            l.text(Font::body, bx + 28, 30 + (60 - ui::font_height(Font::body)) / 2, rb, col::on_accent, 1450);
            used = used < 110 ? 110 : used;
        }
    }
    if (!ov_open_)
        return used;
    // The Room menu: a panel on the right two thirds (wide enough for the quick messages and the
    // values in every language).
    const int x = 620, y = 130, w = 1240, h = 920;
    panel(l, x, y, w, h, col::bg, 232);
    char b[200];
    l.text(Font::title, x + 40, y + 24, rs.name[0] ? rs.name : tr(S::ov_title), col::text, w - 80);
    // your ping and the host's PS5 link
    int yy = y + 96;
    {
        int xx = x + 40;
        if (rs.you_rtt >= 0)
        {
            xx += draw_bars(l, xx, yy, rooms::bars_of(rs.you_tier), false) + 12;
            std::snprintf(b, sizeof b, "%s %d ms", tr(S::ov_you), rs.you_rtt);
            xx += l.text(Font::small, xx, yy + 4, b, col::text) + 40;
        }
        if (rs.link_rtt >= 0)
        {
            xx += draw_bars(l, xx, yy, rooms::bars_of(rs.link_tier), false) + 12;
            std::snprintf(b, sizeof b, "%s %d ms", tr(S::ov_host_link), rs.link_rtt);
            l.text(Font::small, xx, yy + 4, b, col::text);
        }
        yy += 54;
    }
    // the held chords, always at the top for a player (Controller help has them with the buttons)
    if (!v.role.viewer())
        yy += l.text_wrap(Font::small, x + 40, yy - 8, w - 80, tr(S::ov_chords), col::accent, 2) + 8;
    // who is in the room: players and, where the room takes them, who watches
    if (rs.viewers_max > 0 || rs.n_viewers > 0)
    {
        std::snprintf(b, sizeof b, tr(S::vw_room_counts), rs.n_players, rs.size > 0 ? rs.size : rs.n_players, rs.n_viewers,
                      rs.viewers_max > rs.n_viewers ? rs.viewers_max : rs.n_viewers);
        l.text(Font::small, x + 40, yy - 8, b, col::muted, w - 80);
        yy += 34;
        if (rs.n_viewers)
        {
            char names[720] = {}, line[800]; // up to 16 names (cut at the panel's width)
            for (int i = 0; i < rs.n_viewers; ++i)
            {
                const std::size_t o = std::strlen(names);
                std::snprintf(names + o, sizeof names - o, "%s%s", i ? ", " : "", rs.viewers[i].name);
            }
            std::snprintf(line, sizeof line, tr(S::vw_names), names);
            l.text(Font::small, x + 40, yy - 8, line, col::muted, w - 80);
            yy += 34;
        }
    }
    // the host's ready check: "I'm ready" above everything else
    if (ready_pending(rs))
    {
        const bool s = ov_sel_ == kOvReady;
        std::snprintf(b, sizeof b, tr(S::ov_ready), rs.ready_left_s);
        panel(l, x + 30, yy, w - 60, 52, s ? col::accent : col::panel, 240);
        l.text(Font::body, x + 52, yy + (52 - ui::font_height(Font::body)) / 2, b, s ? col::on_accent : col::text, w - 100);
        yy += 62;
    }
    // watching: "Ask for a seat" in the same place, greyed with why while it can't be pressed
    else if (const role::SeatRowState seat = seat_state(v); seat.row != role::SeatRow::hidden)
    {
        const bool s = ov_sel_ == kOvSeat;
        const bool on = seat.can_press();
        const char *why = seat.row == role::SeatRow::asked     ? tr(S::vw_seat_asked)
                          : seat.row == role::SeatRow::no_seat ? tr(S::vw_seat_none)
                                                               : nullptr;
        char wb[96];
        if (seat.row == role::SeatRow::wait)
        {
            std::snprintf(wb, sizeof wb, tr(S::vw_seat_wait), seat.left_s);
            why = wb;
        }
        panel(l, x + 30, yy, w - 60, 52, s ? (on ? col::accent : col::panel_hi) : col::panel, 240);
        const std::uint32_t tc = s && on ? col::on_accent : on ? col::text : col::muted;
        l.text(Font::body, x + 52, yy + (52 - ui::font_height(Font::body)) / 2, tr(S::vw_seat_ask), tc, w - 560);
        if (why)
            l.text(Font::small, x + w - 470, yy + (52 - ui::font_height(Font::small)) / 2, why, s && on ? col::on_accent : col::muted, 430);
        yy += 62;
    }
    // quick messages: 4 x 4
    const bool chat_ok = std::strcmp(rs.chat, "off") != 0 && !rs.muted_chat && rs.chat[0];
    const int cw = (w - 80 - 24) / 4, chh = 72;
    for (int i = 0; i < kQuickCells; ++i)
    {
        const int cx = x + 40 + (i % 4) * (cw + 8), cy = yy + (i / 4) * (chh + 8);
        const bool s = ov_sel_ == i;
        panel(l, cx, cy, cw, chh, s ? col::accent : col::panel, 240);
        const char *q = quick_text(i + 1);
        const std::uint32_t qc = s ? col::on_accent : chat_ok ? col::text : col::muted;
        // one line when it fits, else two (longer words in other languages)
        if (Canvas::text_width(Font::small, q) <= cw - 28)
            l.text(Font::small, cx + 14, cy + (chh - ui::font_height(Font::small)) / 2, q, qc, cw - 20);
        else
            l.text_wrap(Font::small, cx + 14, cy + 4, cw - 28, q, qc, 0);
    }
    yy += 4 * (chh + 8) + 14;
    if (!chat_ok)
    {
        l.text(Font::small, x + 40, yy, tr(!rs.chat[0] ? S::mic_needs_host : rs.muted_chat ? S::chat_muted : S::chat_off), col::warn, w - 80);
        yy += 40;
    }
    // the rows
    Other people[8];
    const int np = others(rs, people, 8);
    const int rows_n = r_people + np + kTailRows;
    // the rows scroll so the one chosen is always on screen (Leave room is last)
    const int fit = (y + h - 90 - yy) / 47;
    int first = r_type;
    if (fit > 0 && ov_sel_ >= r_type && ov_sel_ - r_type >= fit)
        first = ov_sel_ - fit + 1;
    for (int r = first; r < rows_n && yy + 42 <= y + h - 80; ++r)
    {
        const bool s = ov_sel_ == r;
        const char *title = "", *value = nullptr;
        char vb[64];
        if (r == r_type)
            title = tr(S::ov_type);
        else if (r == r_mic)
            title = tr(S::ov_mic), value = tr(mic_on_ ? S::on : S::off);
        else if (r == r_talk)
            title = tr(S::ov_how_talk), value = tr(settings_.voice_ptt ? S::talk_ptt : S::talk_open);
        else if (r == r_duck)
            title = tr(S::ov_duck), value = tr(settings_.duck == 0 ? S::duck_off : settings_.duck == 1 ? S::duck_little : S::duck_more);
        else if (r == r_show_chat)
            title = tr(S::ov_show_chat), value = tr(settings_.show_chat ? S::on : S::off);
        else if (r < r_people + np)
        {
            const Other &pl = people[r - r_people];
            title = pl.name;
            if (mixer_.muted(pl.id))
                value = tr(S::ov_muted);
            else
            {
                std::snprintf(vb, sizeof vb, tr(S::ov_volume), mixer_.volume(pl.id));
                value = vb;
            }
        }
        else if (r == r_people + np)
            title = tr(S::help_title);
        else if (r == r_people + np + 1)
            title = tr(S::ov_rules);
        else
            title = tr(net::now_us() < ov_leave_until_ ? S::ov_leave_again : S::ov_leave);
        panel(l, x + 30, yy, w - 60, 42, s ? col::panel_hi : col::panel, 235);
        if (s)
            panel(l, x + 30, yy, 6, 42, col::accent, 255);
        l.text(Font::small, x + 52, yy + (42 - ui::font_height(Font::small)) / 2, title, col::text, w - 540);
        if (value)
            l.text(Font::small, x + w - 470, yy + (42 - ui::font_height(Font::small)) / 2, value, s ? col::accent : col::muted, 430);
        yy += 47;
    }
    // what works here
    char hint[200];
    std::snprintf(hint, sizeof hint, "✕ %s   ← → %s   □ %s   △ %s   ○ %s", tr(S::hint_choose), tr(S::hint_volume),
                  tr(S::hint_mute), tr(S::hint_flag), tr(S::hint_close));
    l.text(Font::small, x + 40, y + h - 50, hint, col::muted, w - 80);
    // what was just refused, in words (a viewer's mic, a line sent too soon)
    if (ov_note_until_ && net::now_us() < ov_note_until_ && note_[0])
    {
        panel(l, x + 30, y + h - 96, w - 60, 40, col::bg, 255);
        l.text(Font::small, x + 40, y + h - 92, note_, col::warn, w - 80);
    }
    return ui::kH; // the whole layer is drawn on
}
} // namespace play
