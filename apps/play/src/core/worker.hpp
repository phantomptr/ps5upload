// PS5Upload Play - a background thread the screen never waits for.
//
// The owner (one thread, the app's main one) says whether the work is wanted and calls pump()
// often (each frame). The work loops while keep() and calls finished() as its very last step.
// Turning the work off only sets a flag: nobody joins a thread that is still inside a dial or a
// request. Turning it back on before the old thread noticed just lets that thread carry on;
// when it did notice and ended, the next pump() reaps it (a join that returns at once) and
// starts a new one. So there is never more than one thread per Worker, an old thread can not
// miss its stop and leave the owner waiting, and the owner never blocks.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <atomic>
#include <pthread.h>

namespace play
{
class Worker
{
  public:
    using Fn = void *(*)(void *);

    // ---- the owner's thread ----
    void want(bool on) noexcept
    {
        want_.store(on);
    }
    bool wanted() const noexcept
    {
        return want_.load();
    }
    // Asks the work to do its next round now instead of sleeping (take_kick() on its thread).
    void kick() noexcept
    {
        kick_.store(true);
    }
    // Reaps a thread that ended; starts one when the work is wanted and none is left. Never waits
    // for work in progress. False: the thread could not be made (the work is no longer wanted).
    bool pump(Fn fn, void *arg) noexcept
    {
        if (has_ && done_.load())
        {
            pthread_join(thread_, nullptr); // it is past its last step: returns at once
            has_ = false;
        }
        if (has_ || !want_.load())
            return true;
        done_.store(false);
        if (pthread_create(&thread_, nullptr, fn, arg) != 0)
        {
            done_.store(true);
            want_.store(false);
            return false;
        }
        has_ = true;
        return true;
    }
    // A thread exists and has not ended yet.
    bool busy() const noexcept
    {
        return has_ && !done_.load();
    }
    // For tests and a tidy exit only: turns the work off and waits for the thread.
    void stop_and_wait() noexcept
    {
        want_.store(false);
        if (has_)
            pthread_join(thread_, nullptr);
        has_ = false;
    }

    // ---- the work's thread ----
    bool keep() const noexcept
    {
        return want_.load();
    }
    bool take_kick() noexcept
    {
        return kick_.exchange(false);
    }
    // The last thing the thread does: nothing of the owner's is touched after it.
    void finished() noexcept
    {
        done_.store(true);
    }

  private:
    pthread_t thread_{};
    bool has_ = false; // the owner's: thread_ is a thread not joined yet
    std::atomic<bool> want_{false}, done_{true}, kick_{false};
};
} // namespace play
