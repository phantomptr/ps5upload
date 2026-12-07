// PS5Upload Play - chat (13.1.12): one panel for both sides. In a game, TOUCHPAD + △ opens it over
// the picture (the game gets "nothing pressed" while it is open); on the host's TV, My room's Chat
// opens it as a screen. The last lines (scroll back through the engine's 50), a row of quick
// messages, and the keyboard: ✕ types, R2 sends, ○ closes (TOUCHPAD + △ too, in a game).
// Also the controls cheat sheet (TOUCHPAD + one button) drawn with the controller's buttons.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include "../core/notice.hpp"
#include "log.hpp"
#include "platform.hpp"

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

// A straight-alpha box (the overlay layer keeps alpha; on the full-screen picture it is opaque).
void box(Canvas &l, int x, int y, int w, int h, std::uint32_t c, unsigned a) noexcept
{
    for (int yy = y < 0 ? 0 : y; yy < y + h && yy < ui::kH; ++yy)
        for (int xx = x < 0 ? 0 : x; xx < x + w && xx < ui::kW; ++xx)
            l.pixels()[yy * ui::kW + xx] = (c & 0xffffffu) | (a << 24);
}

enum Zone : int
{
    z_lines = 0,
    z_quick = 1,
    z_keys = 2,
};
constexpr int kShown = 7; // lines on screen at once
} // namespace

const chat::Log &App::chat_lines() const noexcept
{
    if (fake_.on)
        return fake_.chat;
    return cp_.host ? host_chat_ : ov_chat_;
}

void App::chat_open(bool host) noexcept
{
    cp_ = ChatPanel{};
    cp_.open = true;
    cp_.host = host;
    cp_.kb.reset("", chat::kTextMax, false);
    if (host)
    {
        host_->chat_read();
        go(Screen::host_chat);
    }
    else
    {
        ov_open_ = false;
        pad_help_open_ = false;
        guest_->chat_read();
    }
    platform::blip(platform::Blip::choose);
    dirty_ = true;
}

void App::chat_close() noexcept
{
    const bool host = cp_.host;
    cp_.open = false;
    cp_.kb.reset("", 1, false);
    if (host)
    {
        host_->chat_read();
        back();
        return;
    }
    guest_->chat_read();
    platform::blip(platform::Blip::back);
    dirty_ = true;
}

void App::chat_input(std::uint32_t p) noexcept
{
    if (p & pad::kCircle)
        return chat_close();
    // what the room allows (the host always may)
    const char *mode = "on";
    bool muted = false;
    if (!cp_.host)
    {
        const GuestView v = guest_view();
        mode = v.room.chat[0] ? v.room.chat : "off";
        muted = v.room.muted_chat;
    }
    else
    {
        const CompanionView hv = host_view();
        if (hv.doc.room.chat[0])
            mode = hv.doc.room.chat;
    }
    const bool can_chat = std::strcmp(mode, "off") != 0 && !muted;
    const bool can_type = can_chat && std::strcmp(mode, "quick") != 0;
    auto say = [&](S s) {
        std::snprintf(note_, sizeof note_, "%s", tr(s));
        note_until_ = net::now_us() + 3000000;
        ov_note_until_ = note_until_;
        platform::blip(platform::Blip::bad);
    };
    auto notice_ok = [&]() {
        if (cp_.host)
            return true; // the host's own notice goes with each line (settings_.notice)
        return need_notice(static_cast<int>(notice::Need::chat), Pending::none);
    };
    auto send_quick = [&](int id) {
        if (!can_chat)
            return say(muted ? S::chat_muted : S::chat_off);
        if (!notice_ok())
            return;
        const bool sent = cp_.host ? host_->chat_quick(id, settings_.notice) : guest_->send_quick(id);
        if (!sent)
            return say(S::chat_slow);
        platform::blip(platform::Blip::choose);
    };
    auto send_text = [&]() {
        const char *t = cp_.kb.text();
        if (!*t)
            return;
        if (!can_type)
            return say(!can_chat ? (muted ? S::chat_muted : S::chat_off) : S::chat_quick_only);
        if (!notice_ok())
            return;
        const bool sent = cp_.host ? host_->chat_text(t, settings_.notice) : guest_->send_text(t);
        if (!sent)
            return say(S::chat_slow);
        cp_.kb.reset("", chat::kTextMax, false);
        cp_.scroll = 0;
        platform::blip(platform::Blip::choose);
    };
    if (p & pad::kR2)
        return send_text();
    const chat::Log &log_ = chat_lines();
    const int max_scroll = log_.size() > kShown ? log_.size() - kShown : 0;
    switch (cp_.zone)
    {
    case z_lines:
        if (p & kUp)
            cp_.scroll = cp_.scroll < max_scroll ? cp_.scroll + 1 : max_scroll, platform::blip(platform::Blip::move);
        if (p & kDown)
        {
            if (cp_.scroll > 0)
                --cp_.scroll;
            else
                cp_.zone = z_quick;
            platform::blip(platform::Blip::move);
        }
        break;
    case z_quick:
        if (p & kLeftB)
            cp_.quick = (cp_.quick + chat::kQuick - 1) % chat::kQuick, platform::blip(platform::Blip::move);
        if (p & kRight)
            cp_.quick = (cp_.quick + 1) % chat::kQuick, platform::blip(platform::Blip::move);
        if (p & kUp)
            cp_.zone = z_lines, platform::blip(platform::Blip::move);
        if (p & kDown)
            cp_.zone = z_keys, platform::blip(platform::Blip::move);
        if (p & pad::kCross)
            send_quick(cp_.quick + 1);
        break;
    default:
        if ((p & kUp) && cp_.kb.row() == 0)
        {
            cp_.zone = z_quick;
            platform::blip(platform::Blip::move);
            break;
        }
        if (p & kUp)
            cp_.kb.move(0, -1);
        if (p & kDown)
            cp_.kb.move(0, 1);
        if (p & kLeftB)
            cp_.kb.move(-1, 0);
        if (p & kRight)
            cp_.kb.move(1, 0);
        if (p & (kUp | kDown | kLeftB | kRight))
            platform::blip(platform::Blip::move);
        if (p & pad::kSquare)
            cp_.kb.del(), platform::blip(platform::Blip::back);
        if (p & pad::kTriangle)
            cp_.kb.space(), cp_.typed_us = net::now_us(), platform::blip(platform::Blip::choose);
        if (p & pad::kL1)
            cp_.kb.toggle_symbols(), platform::blip(platform::Blip::move);
        if (p & pad::kR1)
            cp_.kb.toggle_shift(), platform::blip(platform::Blip::move);
        if (p & pad::kCross)
        {
            cp_.typed_us = net::now_us();
            if (cp_.kb.press())
                send_text(); // the keyboard's own Done key sends too
            else
                platform::blip(platform::Blip::choose);
        }
        break;
    }
    dirty_ = true;
}

void App::draw_chat_panel(Canvas &c, bool layer) noexcept
{
    const unsigned a = layer ? 238u : 255u;
    const int x = 180, y = 50, w = 1560, h = 990;
    box(c, x, y, w, h, col::bg, a);
    for (int t = 0; t < 4; ++t)
        box(c, x, y + t, w, 1, col::accent, 255);
    // the title, what the room allows, and how it works
    const char *mode = "on";
    bool muted = false;
    if (!cp_.host)
    {
        const GuestView v = fake_.on ? fake_.guest : guest_view();
        mode = v.room.chat[0] ? v.room.chat : "off";
        muted = v.room.muted_chat;
    }
    else
    {
        const CompanionView hv = host_view();
        if (hv.doc.room.chat[0])
            mode = hv.doc.room.chat;
    }
    {
        const int tw = c.text(Font::title, x + 40, y + 20, tr(S::chat_title), col::text, 400);
        const char *why = muted                          ? tr(S::chat_muted)
                          : !std::strcmp(mode, "off")    ? tr(S::chat_off)
                          : !std::strcmp(mode, "quick") ? tr(S::chat_quick_only)
                                                         : nullptr;
        if (why)
            c.text(Font::small, x + 80 + tw, y + 34, why, col::warn, w - tw - 120);
    }
    // the lines: newest at the bottom, scrolled back by cp_.scroll
    const chat::Log &lg = chat_lines();
    const bool hide = settings_.hide_rude == 1 || (settings_.hide_rude == -1 && !std::strcmp(mode, "quick"));
    const int ly = y + 92, lh = 50, lbox = kShown * lh + 16;
    box(c, x + 30, ly, w - 60, lbox, cp_.zone == z_lines ? col::panel_hi : col::panel, 255);
    if (!lg.size())
        c.text(Font::body, x + 56, ly + (lbox - ui::font_height(Font::body)) / 2, tr(S::chat_none), col::muted, w - 120);
    const int last = lg.size() - 1 - cp_.scroll;
    for (int k = 0; k < kShown; ++k)
    {
        const int i = last - (kShown - 1 - k);
        if (i < 0 || i > last)
            continue;
        const chat::Line &ln = lg.at(i);
        char text[700], shown[760];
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
        c.text(Font::body, x + 56, ly + 8 + k * lh + (lh - ui::font_height(Font::body)) / 2, shown,
               ln.mine ? col::muted : col::text, w - 120);
    }
    if (cp_.scroll > 0)
        c.text(Font::small, x + w - 120, ly + 8, "…", col::accent); // older lines above
    // quick messages: a row, the chosen one in the middle when it can be
    const int qy = ly + lbox + 16, qh = 64, qw = 360, qn = 4;
    int first = cp_.quick - 1;
    first = first < 0 ? 0 : first > chat::kQuick - qn ? chat::kQuick - qn : first;
    const bool can_chat = std::strcmp(mode, "off") != 0 && !muted;
    for (int k = 0; k < qn; ++k)
    {
        const int i = first + k;
        const int cx = x + 30 + k * (qw + 12);
        const bool s = cp_.zone == z_quick && cp_.quick == i;
        box(c, cx, qy, qw, qh, s ? col::accent : col::panel, 255);
        c.text(Font::small, cx + 14, qy + (qh - ui::font_height(Font::small)) / 2, quick_text(i + 1),
               s ? col::on_accent : can_chat ? col::text : col::muted, qw - 28);
    }
    c.text(Font::small, x + 30 + qn * (qw + 12) + 4, qy + (qh - ui::font_height(Font::small)) / 2, "← →", col::muted);
    // the line being typed
    const int ty = qy + qh + 16, th = 72;
    box(c, x + 30, ty, w - 60, th, cp_.zone == z_keys ? col::panel_hi : col::panel, 255);
    char typed[300];
    cp_.kb.shown(typed, sizeof typed - 2, false);
    if (cp_.zone == z_keys)
        std::strncat(typed, "_", sizeof typed - std::strlen(typed) - 1);
    if (typed[0])
        c.text(Font::body, x + 56, ty + (th - ui::font_height(Font::body)) / 2, typed, col::text, w - 120);
    else
        c.text(Font::body, x + 56, ty + (th - ui::font_height(Font::body)) / 2, tr(S::kb_title_chat), col::muted, w - 120);
    // the keyboard
    const int kw = 140, kh = 60, kg = 10, ky = ty + th + 14, kx0 = x + 30;
    for (int r = 0; r < textkb::kRows; ++r)
        for (int ci = 0; ci < textkb::kCols; ++ci)
        {
            const char *label;
            const textkb::Special sp = cp_.kb.key(r, ci, &label);
            int span = 1;
            if (r == 3)
            {
                if (sp == textkb::k_space && ci != 2)
                    continue;
                if (sp == textkb::k_delete && ci != 7)
                    continue;
                span = sp == textkb::k_space ? 5 : sp == textkb::k_delete ? 2 : 1;
            }
            const int kx = kx0 + ci * (kw + kg), yy = ky + r * (kh + kg);
            const int ww = span * kw + (span - 1) * kg;
            const bool sel = cp_.zone == z_keys && cp_.kb.row() == r &&
                             (cp_.kb.col() == ci || (span > 1 && cp_.kb.col() >= ci && cp_.kb.col() < ci + span));
            const bool lit = (sp == textkb::k_shift && cp_.kb.shift()) || (sp == textkb::k_symbols && cp_.kb.symbols());
            box(c, kx, yy, ww, kh, sel ? col::accent : lit ? col::accent_dim : col::panel, 255);
            const char *t = label;
            if (sp == textkb::k_shift)
                t = tr(S::kb_shift);
            else if (sp == textkb::k_symbols)
                t = tr(cp_.kb.symbols() ? S::kb_letters : S::kb_symbols);
            else if (sp == textkb::k_space)
                t = tr(S::kb_space);
            else if (sp == textkb::k_delete)
                t = "←";
            else if (sp == textkb::k_done)
                t = tr(S::hint_send);
            const Font f = sp == textkb::k_char ? Font::body : Font::small;
            c.text_center(f, kx + ww / 2, yy + (kh - ui::font_height(f)) / 2, t, sel ? col::on_accent : col::text);
        }
    // what the buttons do here
    int hx = x + 40;
    const int hy = y + h - 58, hs = 40;
    auto hint = [&](Canvas::Glyph g, S s) {
        hx += c.button(g, hx, hy, hs) + 8;
        hx += c.text(Font::small, hx, hy + (hs - ui::font_height(Font::small)) / 2, tr(s), col::muted) + 28;
    };
    hint(Canvas::Glyph::cross, cp_.zone == z_quick ? S::hint_send : S::hint_type);
    hint(Canvas::Glyph::r2, S::hint_send);
    hint(Canvas::Glyph::square, S::hint_delete);
    hint(Canvas::Glyph::triangle, S::kb_space);
    hint(Canvas::Glyph::circle, S::hint_close);
    // a refusal ("Slow down"), in words
    if (note_until_ && net::now_us() < note_until_ && note_[0])
        c.text(Font::small, hx + 20, hy + (hs - ui::font_height(Font::small)) / 2, note_, col::warn, x + w - hx - 60);
}

// ---- the controls cheat sheet ------------------------------------------------------------
int App::draw_controls(Canvas &c, int x, int y, int w) noexcept
{
    using G = Canvas::Glyph;
    constexpr int kSize = 52, kRow = 72;
    const int th = ui::font_height(Font::body);
    struct Item
    {
        bool hold;
        G keys[4];
        int n;
        S what;
    };
    const Item items[] = {
        {false, {G::touchpad, G::triangle}, 2, S::cs_chat},
        {false, {G::touchpad, G::l1}, 2, S::cs_mic},
        {true, {G::touchpad, G::r1}, 2, S::cs_talk},
        {false, {G::touchpad, G::square}, 2, S::cs_room},
        {true, {G::options, G::touchpad}, 2, S::cs_ps},
        {true, {G::l1, G::r1, G::options, G::touchpad}, 4, S::cs_leave},
    };
    // the buttons column is as wide as its widest row (the leave chord), in every language
    const int hold_w = Canvas::text_width(Font::body, tr(S::cs_hold)) + 14;
    auto key_w = [](G g) {
        // as Canvas::button draws them: a disc for the face buttons, else a pill with the name
        const char *label = g == G::options ? "OPTIONS" : g == G::touchpad ? "TOUCHPAD" : g == G::l1 ? "L1" : "R1";
        return g == G::triangle || g == G::square ? kSize : Canvas::text_width(Font::small, label) + kSize / 2;
    };
    int col_w = 0;
    for (const Item &it : items)
    {
        int ww = it.hold ? hold_w : 0;
        for (int k = 0; k < it.n; ++k)
            ww += (k ? Canvas::text_width(Font::body, "+") + 24 : 0) + key_w(it.keys[k]);
        col_w = ww > col_w ? ww : col_w;
    }
    if (col_w > w / 2 + 120)
        col_w = w / 2 + 120;
    int yy = y;
    for (const Item &it : items)
    {
        int bx = x;
        if (it.hold)
            bx += c.text(Font::body, bx, yy + (kSize - th) / 2, tr(S::cs_hold), col::muted) + 14;
        for (int k = 0; k < it.n; ++k)
        {
            if (k)
                bx += c.text(Font::body, bx + 8, yy + (kSize - th) / 2, "+", col::text) + 16;
            bx += c.button(it.keys[k], bx, yy, kSize);
        }
        const int tx = x + col_w + 30 > bx + 30 ? x + col_w + 30 : bx + 30;
        // smaller words where a language's are long, rather than cut
        const Font f = Canvas::text_width(Font::body, tr(it.what)) <= x + w - tx ? Font::body : Font::small;
        c.text(f, tx, yy + (kSize - ui::font_height(f)) / 2, tr(it.what), col::text, x + w - tx);
        yy += kRow;
    }
    yy += 10;
    yy += c.text_wrap(Font::body, x, yy, w, tr(S::cs_quick_play), col::accent, 2) + 6;
    // the host's profile on that picker ends the game for everyone (13.1.13)
    yy += c.text_wrap(Font::small, x, yy, w, tr(S::cs_never_host), col::warn, 2) + 10;
    return yy - y;
}
} // namespace play
