// PS5Upload Play - a connection that went quiet.
//
// A computer that is switched off, put to sleep or unplugged says nothing: its socket stays open
// here and a read simply never returns anything, for as long as the system keeps trying (many
// minutes). Each long-lived socket of the app hears from its other side every few seconds while
// it is alive (answers to this app's own pings, the status, the hub's pings), so one that brought
// no byte at all for much longer than that is gone: it is closed, and the usual way back runs.
// Pure logic: the caller says how many bytes have come in so far and what time it is.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstdint>

namespace play
{
class Quiet
{
  public:
    // From now on: `count` bytes have come in so far.
    void start(std::uint64_t count, std::uint64_t now_us) noexcept
    {
        count_ = count;
        since_ = now_us;
    }
    // True when nothing came in for `limit_us` (0: never).
    bool gone(std::uint64_t count, std::uint64_t now_us, std::uint64_t limit_us) noexcept
    {
        if (count != count_)
        {
            count_ = count;
            since_ = now_us;
            return false;
        }
        return limit_us != 0 && now_us >= since_ && now_us - since_ >= limit_us;
    }

  private:
    std::uint64_t count_ = 0, since_ = 0;
};
} // namespace play
