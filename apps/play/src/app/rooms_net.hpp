// PS5Upload Play - the Join list's network side (docs/ROOMS.md): the hub's room list, a lookup of
// friends' rooms, and a room's Details (the host engine's preview, with a real round trip when
// this PS5 reaches the engine directly). One thread, short GETs over the hub's TLS client; the
// waiting room stays the app's only long-lived hub socket. A 429 is waited out silently (its
// Retry-After, with jitter); nothing is asked while the Join screen is not up.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/rooms.hpp"
#include "../core/worker.hpp"
#include "../net/hub.hpp"

#include <atomic>
#include <cstdint>
#include <pthread.h>

namespace play
{
class RoomsNet
{
  public:
    enum class State : std::uint8_t
    {
        idle,
        loading,
        ok,
        unreachable, // "Can't reach the rooms list. Check your internet."
        off,         // the hub has rooms off, or a self-hosted hub without them
    };
    enum class Detail : std::uint8_t
    {
        none,
        loading,
        ok,
        old_host,   // no preview capability: "More details need the host to update PS5Upload"
        no_direct,  // the hub's previews are off (cut-back): "Details need a direct connection"
        no_answer,  // the host didn't answer
        gone,       // the room closed
        failed,
    };
    struct View
    {
        State state = State::idle;
        std::uint32_t rev = 0;
        rooms::List list;
        rooms::Card friends[8];
        int n_friends = 0;
        bool friends_known = false;
        // Details for one card
        Detail detail = Detail::none;
        char detail_key[72] = {}; // the room id, or addr:port for a nearby game
        rooms::Preview preview;
        int measured_ms = -1; // a real round trip (a direct way), -1 none
        // Home's "N public rooms open now" (rooms::open_count): -1 not known (not asked yet, the
        // hub not reached, or rooms off), so nothing is shown.
        int open_now = -1;
        // The rooms server's status line (rooms::server_status of the last list, count or friends
        // GET; a preview's answer is the host's, not the hub's), and the round trip of its last
        // answer that came (ms, -1 none).
        rooms::Server server = rooms::Server::checking;
        int server_ms = -1;
        // A room by its code (find(), docs/ROOM_CODES.md): `find_done` once the hub answered (or
        // couldn't), then `find` says how, with the room in `found` and a 429's wait in
        // `find_retry_s`. `find_seq` is the ask it answers.
        bool find_done = false;
        std::uint32_t find_seq = 0;
        rooms::Find find = rooms::Find::failed;
        rooms::Card found;
        int find_retry_s = 0;
    };

    void init(const char *hub_ws_url) noexcept;
    // Another hub chosen in Settings (#1166): what came from the last one is dropped, and the
    // list is asked again from this one (when the Join list is up).
    void set_hub(const char *hub_ws_url) noexcept;
    // While the Join list is up. None of these waits for a request in progress (a hub request
    // may take 6 s): stop() only says so, and the thread ends by itself; pump() (each frame)
    // reaps it and starts one again when the list is wanted.
    void start() noexcept;
    void stop() noexcept;
    void pump() noexcept;
    bool running() const noexcept
    {
        return work_.wanted();
    }
    // Tests: stop, and wait for the thread.
    void stop_and_wait() noexcept
    {
        work_.stop_and_wait();
    }
    // The first page again of this tab, with this sort and filter (the hub sorts and filters the
    // Public tab too; the Private tab has neither). A sort alone is applied on this PS5 to the
    // list it has (rooms::sort): that needs no new list.
    void refresh(rooms::Tab t, rooms::Sort s, const rooms::Filter &f) noexcept;
    // Is it time to read the list again by itself? Only a list on show that came (a failed one
    // has its own backoff), of one page (a refresh would drop the pages "More rooms" added and
    // the room under the cursor with them), every rooms::kRefreshS seconds, never before the
    // hub's own wait (a 429's Retry-After: `next_ok`).
    static bool auto_due(State st, int pages, std::uint64_t now, std::uint64_t next_auto,
                         std::uint64_t next_ok) noexcept
    {
        return st == State::ok && pages <= 1 && next_auto != 0 && now >= next_auto && now >= next_ok;
    }
    void more() noexcept;
    // Home is up: its count of public rooms open now is asked for when it is due (at most every
    // rooms::kOpenCountS seconds). Off: not asked, and the Join list's refresh by itself runs only
    // while the list is up.
    void set_home(bool on) noexcept;
    // Is home's count due? Only on home, at most every rooms::kOpenCountS seconds (`next_count`),
    // never before the hub's own wait for the list (a 429's Retry-After: `next_ok`).
    static bool count_due(bool home, std::uint64_t now, std::uint64_t next_count, std::uint64_t next_ok) noexcept
    {
        return home && now >= next_count && now >= next_ok;
    }
    // The friends' lobbies to look up (Play again passes that carry one); asked at the hub's pace.
    void set_friends(const char *const *lobbies, const char *const *names, int n) noexcept;
    // Details for a card (the preview, and a round trip on a direct way: a nearby game).
    void details(const rooms::Card &c) noexcept;
    // Asks the hub for the room with this code (GET /rooms/find with its fingerprint; the code
    // never leaves this PS5). Asked at once while the thread runs (start() it); the answer lands
    // in View (find_done). Returns the ask's number (View::find_seq), 0 when `code` is not a code.
    std::uint32_t find(const char *code) noexcept;
    void clear_details() noexcept;
    View view() noexcept;
    std::uint32_t rev() const noexcept
    {
        return rev_.load();
    }
    // The hub's https base (the main thread's copy: set by init() and set_hub()).
    const char *base() const noexcept
    {
        return shown_base_;
    }

  private:
    static void *entry(void *self) noexcept;
    void main() noexcept;
    bool wait_turn(std::uint64_t &next_ok) noexcept;
    void fetch_list(bool more, bool quiet = false) noexcept;
    void fetch_count() noexcept;
    // the count from a list of the default query (the Join list's or home's own ask)
    void note_count(const rooms::List &l, bool ok, int status) noexcept;
    void fetch_friends() noexcept;
    void fetch_details() noexcept;
    void fetch_find() noexcept;
    // `server`: this answer says how the hub is (the list, the count, a friends lookup; not a preview).
    int hub_get(const char *path, std::uint64_t &next_ok, int *status, bool server = true) noexcept;

    net::HubLink http_;
    char base_[128] = {};       // under lock_ (the thread reads it per request)
    char shown_base_[128] = {}; // the main thread's
    bool hub_reset_ = false;    // set_hub: the thread's own waits start over (under lock_)
    char body_[48 * 1024];
    Worker work_;
    pthread_mutex_t lock_ = PTHREAD_MUTEX_INITIALIZER;
    std::atomic<std::uint32_t> rev_{0};
    View v_;
    // asks (under lock_)
    bool want_list_ = false, want_more_ = false, want_detail_ = false, want_find_ = false;
    char find_ck_[24] = {};
    std::uint32_t find_seq_ = 0;
    std::uint64_t next_find_ = 0; // a 429's wait for lookups by code
    rooms::Tab tab_ = rooms::Tab::pub;
    rooms::Sort sort_ = rooms::Sort::best;
    rooms::Filter filter_;
    rooms::Card detail_card_;
    char lobbies_[8][24] = {};
    char names_[8][40] = {};
    int n_lobbies_ = 0;
    std::uint64_t next_friends_ = 0;
    int every_s_ = 60;
    // backoff per kind of request (a 429's Retry-After, jittered)
    std::uint64_t next_list_ = 0, next_status_ = 0, next_preview_ = 0;
    int fails_ = 0;
    // the list asked again by itself (rooms::kRefreshS), and how many pages it holds
    std::uint64_t next_auto_ = 0;
    int pages_ = 0;
    // home's count (set_home), and when it may be asked again
    bool home_ = false;
    std::uint64_t next_count_ = 0;
};
} // namespace play
