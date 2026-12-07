// PS5Upload Play - the controller's shortcuts while playing on a friend's console. Every one is
// TOUCHPAD + one button:
//   TOUCHPAD + △          chat
//   TOUCHPAD + L1         mic on / off
//   hold TOUCHPAD + R1    push to talk
//   TOUCHPAD + □          the Room menu (OPTIONS + TOUCHPAD, then △ still works too)
//   hold OPTIONS + TOUCHPAD 1 s           the host's PS button (the PS button stays with this console)
//   hold L1 + R1 + OPTIONS + TOUCHPAD 1 s leave
// TOUCHPAD alone still reaches the game, kWindowUs late: it is kept back while waiting to see
// whether L1, R1, △, □ or OPTIONS follows. When one does, none of the shortcut's buttons reach
// the game (each is kept back until it is let go). A touchpad tap shorter than the wait reaches
// the game as a short press once the wait is over.
// Room voice (the Play Rooms design's 7A.3): with push-to-talk on Create (set_ptt_on_create),
// Create never reaches the game; holding it is talking (`talk`) as TOUCHPAD + R1 is.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "proto.hpp"

#include <cstdint>

namespace play
{
class Chords
{
  public:
    static constexpr std::uint64_t kHoldUs = 1000000;
    static constexpr std::uint64_t kPsPressUs = 250000;
    static constexpr std::uint64_t kWindowUs = 100000; // TOUCHPAD kept back this long
    static constexpr std::uint64_t kTapUs = 60000;      // a short touchpad tap, sent late
    static constexpr std::uint32_t kTp = proto::pad::kTouchpad;
    static constexpr std::uint32_t kBase = proto::pad::kOptions | proto::pad::kTouchpad;
    static constexpr std::uint32_t kLeave = kBase | proto::pad::kL1 | proto::pad::kR1;
    // The buttons that make a shortcut with TOUCHPAD.
    static constexpr std::uint32_t kPartners =
        proto::pad::kL1 | proto::pad::kR1 | proto::pad::kTriangle | proto::pad::kSquare | proto::pad::kOptions;

    struct Out
    {
        std::uint32_t buttons = 0; // what goes to the host
        bool leave = false;        // the leave chord completed (once per hold)
        bool ps_sent = false;      // the PS chord completed (once per hold)
        float ps_progress = 0;     // 0-1 while the PS chord is held (for the on-screen ring)
        float leave_progress = 0;  // 0-1 while the leave chord is held
        bool talk = false;         // TOUCHPAD + R1 held (or Create while it is push-to-talk)
        bool room_menu = false;    // TOUCHPAD + □, or OPTIONS + TOUCHPAD then △ (once)
        bool chat = false;         // TOUCHPAD + △ (once)
        bool mic_toggle = false;   // TOUCHPAD + L1 (once, when L1 is let go)
    };

    // Create is push-to-talk (the guest's PS & Create are blocked, or the person is from Rooms).
    void set_ptt_on_create(bool on) noexcept
    {
        ptt_create_ = on;
    }
    bool ptt_on_create() const noexcept
    {
        return ptt_create_;
    }

    Out update(std::uint32_t raw, std::uint64_t now_us) noexcept
    {
        namespace pb = proto::pad;
        Out o;
        const std::uint32_t went_down = raw & ~was_;
        const std::uint32_t went_up = was_ & ~raw;
        const bool tp = (raw & kTp) != 0;
        // when each partner last went down (a partner a moment before TOUCHPAD counts too)
        for (int i = 0; i < 32; ++i)
            if ((went_down >> i & 1u) && (kPartners >> i & 1u))
                down_at_[slot(1u << i)] = now_us ? now_us : 1;

        // ---- TOUCHPAD: kept back, passed to the game, or the start of a shortcut
        if (tp && (went_down & kTp))
        {
            state_ = State::waiting;
            tp_at_ = now_us ? now_us : 1;
            std::uint32_t recent = 0;
            for (int i = 0; i < 32; ++i)
            {
                const std::uint32_t b = 1u << i;
                if ((kPartners & b) && (raw & b) && b != pb::kOptions && now_us - down_at_[slot(b)] <= kWindowUs)
                    recent |= b;
            }
            // OPTIONS held (however long): the PS / leave chord, as it always was
            if (raw & pb::kOptions)
                recent |= pb::kOptions;
            if (recent)
                engage(recent, raw, o);
        }
        else if (state_ == State::waiting)
        {
            if (!tp)
            {
                // let go within the wait: a short tap for the game, late
                state_ = State::idle;
                tap_until_ = now_us + kTapUs;
            }
            else if (raw & kPartners & went_down)
                engage(raw & kPartners & went_down, raw, o);
            else if (now_us - tp_at_ >= kWindowUs)
                state_ = State::passed;
        }
        else if (state_ == State::passed)
        {
            if (!tp)
                state_ = State::idle;
            // OPTIONS with a touchpad already down: still the PS chord (kept from the game now)
            else if (went_down & pb::kOptions)
                engage(pb::kOptions, raw, o);
        }
        else if (state_ == State::chord)
        {
            // more buttons while TOUCHPAD is down join the shortcut
            if (tp && (raw & kPartners & went_down))
                actions(raw & kPartners & went_down, raw, o);
        }

        // TOUCHPAD + L1: the mic switch, when L1 is let go (L1 on its way to the leave chord is not)
        if (l1_clean_ && (raw & (pb::kOptions | pb::kR1)))
            l1_clean_ = false;
        if ((went_up & pb::kL1) && l1_clean_)
        {
            l1_clean_ = false;
            o.mic_toggle = true;
        }
        // hold TOUCHPAD + R1: talking for as long as R1 is held (not on the way to leaving)
        if (talk_r1_ && (!(raw & pb::kR1) || (raw & pb::kOptions)))
            talk_r1_ = false;
        o.talk = talk_r1_;

        // ---- the PS and leave chords (OPTIONS + TOUCHPAD)
        const bool base = (raw & kBase) == kBase && state_ == State::chord;
        const bool all = base && (raw & kLeave) == kLeave;
        if (base && !base_at_)
            base_at_ = now_us ? now_us : 1;
        if (!base)
        {
            base_at_ = 0;
            ps_done_ = false;
        }
        if (all && !leave_at_)
            leave_at_ = now_us ? now_us : 1;
        if (!all)
        {
            leave_at_ = 0;
            leave_done_ = false;
        }
        if (all)
        {
            const std::uint64_t held = now_us - leave_at_;
            o.leave_progress = held >= kHoldUs ? 1.0f : static_cast<float>(held) / kHoldUs;
            if (held >= kHoldUs && !leave_done_)
            {
                leave_done_ = true;
                o.leave = true;
            }
        }
        else if (base && !ps_done_)
        {
            const std::uint64_t held = now_us - base_at_;
            o.ps_progress = held >= kHoldUs ? 1.0f : static_cast<float>(held) / kHoldUs;
            if (held >= kHoldUs)
            {
                ps_done_ = true;
                o.ps_sent = true;
                ps_until_ = now_us + kPsPressUs;
            }
        }

        // ---- what the game gets
        // TOUCHPAD while it is waiting or part of a shortcut, and the shortcut's buttons
        std::uint32_t keep = chord_bits_;
        if (state_ == State::waiting || state_ == State::chord)
            keep |= kTp;
        o.buttons = raw & ~keep;
        // the short tap's press, a little late (kTapUs long)
        if (tap_until_ && now_us < tap_until_)
            o.buttons |= kTp;
        else
            tap_until_ = 0;
        if (ps_until_ && now_us < ps_until_)
            o.buttons |= pb::kPs;
        else
            ps_until_ = 0;
        if (ptt_create_)
        {
            o.talk = o.talk || (raw & pb::kCreate) != 0;
            o.buttons &= ~pb::kCreate;
        }

        // a shortcut's buttons are kept back until each is let go; the shortcut ends with all up
        chord_bits_ &= raw;
        if (state_ == State::chord && !tp && !chord_bits_)
            state_ = State::idle;
        was_ = raw;
        return o;
    }

    // The shortcut in progress (for tests and the hint): TOUCHPAD kept back right now.
    bool waiting() const noexcept
    {
        return state_ == State::waiting;
    }

  private:
    enum class State : std::uint8_t
    {
        idle,
        waiting, // TOUCHPAD down, kept back: a partner may follow
        passed,  // TOUCHPAD alone: the game's
        chord,   // a shortcut: TOUCHPAD and its partners are kept back
    };
    static int slot(std::uint32_t b) noexcept
    {
        namespace pb = proto::pad;
        return b == pb::kL1 ? 0 : b == pb::kR1 ? 1 : b == pb::kTriangle ? 2 : b == pb::kSquare ? 3 : 4;
    }
    void engage(std::uint32_t partners, std::uint32_t raw, Out &o) noexcept
    {
        state_ = State::chord;
        tap_until_ = 0;
        actions(partners, raw, o);
    }
    // Buttons joining a shortcut (TOUCHPAD down): what each does.
    void actions(std::uint32_t partners, std::uint32_t raw, Out &o) noexcept
    {
        namespace pb = proto::pad;
        chord_bits_ |= partners;
        const bool options = (raw & pb::kOptions) != 0;
        if (partners & pb::kTriangle)
        {
            // OPTIONS + TOUCHPAD, then △: the Room menu (as before); TOUCHPAD + △: chat
            if (options)
            {
                o.room_menu = true;
                ps_done_ = true; // no PS press after it
            }
            else
                o.chat = true;
        }
        if ((partners & pb::kSquare) && !options)
            o.room_menu = true;
        if ((partners & pb::kL1) && !options && !(raw & pb::kR1))
            l1_clean_ = true;
        if ((partners & pb::kR1) && !options)
            talk_r1_ = true;
        if (options)
        {
            // L1 / R1 held from before are the leave chord's now: kept back too
            chord_bits_ |= raw & (pb::kL1 | pb::kR1);
            l1_clean_ = talk_r1_ = false;
        }
    }

    State state_ = State::idle;
    std::uint32_t was_ = 0, chord_bits_ = 0;
    std::uint64_t down_at_[5] = {};
    std::uint64_t tp_at_ = 0, tap_until_ = 0;
    std::uint64_t base_at_ = 0, leave_at_ = 0, ps_until_ = 0;
    bool ps_done_ = false, leave_done_ = false, ptt_create_ = false;
    bool l1_clean_ = false, talk_r1_ = false;
};

// Buttons held when a menu hands the controller back to the game (the Room menu, chat, a card
// closed with ✕ or ○) stay kept from the game until they are let go: the press that closed it
// is never the game's.
class Swallow
{
  public:
    // `menu`: the controller is the app's now. Returns the buttons the game may have.
    std::uint32_t update(std::uint32_t buttons, bool menu) noexcept
    {
        if (menu)
        {
            held_ = buttons;
            return 0;
        }
        held_ &= buttons;
        return buttons & ~held_;
    }

  private:
    std::uint32_t held_ = 0;
};
} // namespace play
