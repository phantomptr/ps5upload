// PS5Upload Play - the host's side: the app channel to PS5Upload (/api/play/app, play_app.rs).
// The app dials out, pairs once with a code typed into PS5Upload, then shows the live status
// (Play Together, asks, guests, switches, Remote Play) and sends what the person chooses.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/chat.hpp"
#include "../core/quiet.hpp"
#include "../core/rooms.hpp"
#include "../core/worker.hpp"
#include "../net/net.hpp"

#include <atomic>
#include <cstdint>
#include <pthread.h>

namespace play
{
struct CompanionDoc
{
    std::uint32_t rev = 0; // bumps on every doc received (for redraws)
    bool paired = false;
    // Not paired, and PS5Upload can't tell this PS5 by its address (it runs in a container such as
    // Docker): it pairs only through the helper's grant, never with a code (13.0.15).
    bool address_hidden = false;
    char engine_name[65] = {};
    char engine_version[24] = {};
    char console_name[65] = {};
    char console_addr[48] = {};
    // session
    bool playing = false;
    char codec[12] = {};
    int bitrate_kbps = 0;
    // Play Together
    bool together_open = false, together_playing = false;
    bool has_invite = false;
    char code[8] = {}, code_display[9] = {};
    char url[256] = {};
    char works[12] = {}; // "anywhere" or "wifi"
    int invite_left_s = 0;
    struct Ask
    {
        long long id = 0;
        char name[48] = {};
        char client_kind[12] = {};
        char codec_warning[12] = {};
        // Play Rooms: where the ask came from (invite, again, nearby, friends, rooms, group), the
        // password's check (-1 none, 0 wrong, 1 right), the asking device's tag, a round trip hint,
        // and how many players a PS5's group asks for (many controllers)
        char via[12] = {};
        int password_ok = -1;
        char tag[8] = {};
        int rtt_hint = -1;
        int group_size = 0;
        bool own = false; // the host's own device: "It's me" (`decide` allow "me") gives Player 1
        // Who it is, as far as PS5Upload checked: their device showed the friend pass it was given
        // (`friend` is an object only then), or it showed none and their name reads like this
        // friend's (`like_friend`). A name or a word in the ask never sets `friend_ok`.
        bool friend_ok = false;
        char like_friend[48] = {};
        // They ask to watch, not to play (13.0.8, `role: "viewer"`): "wants to watch".
        bool viewer = false;
    } asks[4];
    int n_asks = 0;
    struct Guest
    {
        long long id = 0;
        int player = 0;
        char name[48] = {};
        char state[16] = {};
        int rtt_ms = -1;
        char via[12] = {};  // "lan" or "internet": how they connect
        char came[12] = {}; // how they found the room (invite, again, nearby, friends, rooms, group)
        char client_kind[12] = {};
        // the way they play over ("lan", "tailscale", "internet") and its tier word (docs/ROUTES.md)
        char route[12] = {};
        char tier[12] = {};
        // Play Rooms
        char tag[8] = {};
        bool from_rooms = false;
        bool muted_voice = false, muted_chat = false;
        long long group = 0; // the guest id of the first player from the same PS5 (0 none)
        bool ready = false;  // said ready in the ready check shown now
        // The host may move them to watching (`can_watch`: their app knows viewers, they are not
        // one of a PS5's controllers). A PS5Upload that does not say: true, as before.
        bool can_watch = true;
        // The PS5 user the host gave them (13.1.11; picking on the TV is off): its id (0 none)
        // and name; they wait for one (`wait_profile`), given but not seated yet (`seating`:
        // `wait_why` "not_seated"), theirs signed out on the PS5 (`user_gone`), the one they had
        // last time here (`last_user`, 0 none: offered first, never given without the host), on
        // the stream's own controller (`stream_seat`: the host's user, nothing to give).
        std::uint32_t user = 0;
        char user_name[48] = {};
        bool wait_profile = false, seating = false, user_gone = false, stream_seat = false;
        std::uint32_t last_user = 0;
        // Quick Play (13.1.12): players choose who they are on the PS5's own picker. `pick`:
        // picking, queued (`queue_pos`, 1 = next), playing (`picked_user`: id and name; no name =
        // a Quick Play guest, `picked_quick`), user, waiting_user, host_pick, taken_user,
        // timed_out, stopped, taken_back, stream_seat; "" from an older PS5Upload. `leftover`: the
        // user was left free by an earlier player. `host_picks`: times they picked the host's.
        char pick[16] = {};
        int queue_pos = 0;
        std::uint32_t picked_id = 0;
        char picked_name[48] = {};
        bool picked_quick = false;
        bool leftover = false;
        int host_picks = 0;
    } guests[4];
    // The host's own controller may have lost its user (`together.host_fix`): `host_fix` set, and
    // the user to pick again (`host_fix_user`, "" not known). `users_full`: the PS5 has as many
    // users signed in as it takes, so no new guest can be made.
    bool host_fix = false;
    char host_fix_user[48] = {};
    bool users_full = false;
    // The PS5's users for giving a player one (`together.ps5_users`, 13.1.11): `assign_known`:
    // this PS5Upload takes the `assign` intent; `n_users` -1 until it read them. `host_user`: the
    // host's own (never a player's), 0 when not known.
    bool assign_known = false;
    struct Ps5User
    {
        std::uint32_t id = 0;
        char name[48] = {};
        bool signed_in = false;
        bool foreground = false;
    } users[16];
    int n_users = -1;
    std::uint32_t host_user = 0;
    // Viewers (13.0.8): who watches, apart from the players (never in `guests`). A viewer has no
    // player number: everything done to one names them by `id`. `viewers_max`: how many may
    // watch (0 nobody); -1: this PS5Upload says nothing about viewers (older than 13.0.8), and
    // then nothing about them is shown or sent.
    struct Viewer
    {
        long long id = 0;
        char name[48] = {};
        char state[16] = {}; // watching, paused, reconnecting
        int rtt_ms = -1;
        char route[12] = {};
        char tier[12] = {};
        char tag[8] = {};
        bool from_rooms = false;
        bool muted_voice = false, muted_chat = false;
        bool paused = false;
        char pause[8] = {};    // why: "players" (to keep the game smooth) or "host"
        bool talk = false;     // the host lets them talk
        bool can_play = false; // their app can take a seat when the host gives one
        // They asked the host for a seat (shown for 120 s; any move ends it): the host gives one
        // or says "not now". Seconds since the ask, -1 none.
        bool asks_seat = false;
        int asks_seat_s = -1;
    } viewers[16]; // up to 16 watch (13.1.12; 4 before)
    int n_viewers = 0;
    int viewers_max = -1;
    // Play Rooms (docs/ROOMS.md): the room block (GET /api/join `room`)
    struct Room
    {
        bool known = false;
        char name[40] = {};
        char vis[10] = {};       // private / friends / public
        int size = 0;
        bool password = false;
        bool approve_friends = true, approve_password = false;
        bool locked = false;
        char chat[8] = {};       // off / quick / on
        char voice[8] = {};      // off / ptt / open
        bool chat_log = false;   // the room's chat comes with the doc (the TV's Chat reads it)
        bool start_muted = false;
        char listed[12] = {};    // off / listing / listed / refused / old_hub
        char listed_why[16] = {};
        char lang[8] = {}, region[16] = {};
        bool nearby = true;
        char game[72] = {};
        int link_rtt = -1;
        char link_tier[12] = {};
        // the ready check: seconds left (-1 none), how many were asked and said ready, all ready
        int ready_left_s = -1, ready_asked = 0, ready_n = 0;
        bool ready_all = false;
        struct Block
        {
            char name[40] = {};
            char tag[8] = {};
        } blocked[8];
        int n_blocked = 0;
    } room;
    // Who may end or loosen the room from this TV (scenario audit): the stream's PS5 user and the
    // console's owner, when the engine says them ("" = not said: anyone here).
    char stream_user[48] = {};
    char console_owner[48] = {};
    int n_guests = 0;
    // switches
    bool block_system_buttons = true;
    int max_players = 3;
    bool stream_seat = false;
    char invites[16] = {}; // "anywhere" / "wifi"
    long long settings_rev = 0;
    int max_guests = 3;
    // around
    bool rp_paired = false;
    // The PS5 users Remote Play is paired as on that PS5Upload (names only; `chosen`: the one a
    // start uses), and whether it takes the `host` intent (13.0.10: Remote Play and the room
    // started from the TV). An older PS5Upload says neither.
    struct RpUser
    {
        char name[48] = {};
        bool chosen = false;
    } rp_users[4];
    int n_rp_users = 0;
    bool can_host = false;
    // The app may talk and hear the room as its host (13.1.13: `remote_play.host_voice`).
    bool host_voice = false;
    int helper_present = -1; // -1 unknown, 0 no, 1 yes
    char keep_awake[16] = {};
};

struct CompanionView
{
    enum Phase : std::uint8_t
    {
        idle,
        connecting,
        unpaired,  // connected; the engine wants a pairing
        pairing,   // a code is on screen
        paired,    // full status in doc
        retrying,  // the socket dropped: coming back
        failed,    // why
    } phase = idle;
    char why[24] = {};
    char pair_code[8] = {}, pair_display[9] = {};
    int pair_left_s = 0;
    std::uint64_t pair_until_us = 0;
    char auth[16] = {}; // "invalid", "other_console", "revoked" (the token stopped working)
    char last_error[32] = {}; // the last intent's error
    std::uint64_t last_error_us = 0; // when it came (the TV says it for a few seconds)
    // Hosting from the couch (the `host` intent): how far it got. `stage`: "" nothing asked,
    // "asked" (sent), "helper" (13.1.20: the PS5 had no helper, PS5Upload starts it first),
    // "starting" (Remote Play), "passcode" (the PS5 user's passcode, typed in
    // PS5Upload), "room" (opening it), "open", or "failed" with `error` (the engine's word).
    struct Hosting
    {
        std::uint32_t req = 0;
        char stage[12] = {};
        char error[32] = {};
    } hosting;
    CompanionDoc doc;
};

class Companion
{
  public:
    // on_token: a new pairing token for addr:port ("" when it stopped working): keep it.
    using TokenFn = void (*)(const char *addr, std::uint16_t port, const char *token, void *ctx);
    Companion(std::uint8_t *msg_buf, std::size_t msg_cap) noexcept;
    ~Companion();
    // The owner's thread never waits for the channel's (core/worker.hpp): start() and stop() only
    // say what is wanted, and pump() - called often, each frame - ends and starts the thread.
    // A start() is a new session: a thread still busy with the last one (another computer, an
    // older token) ends itself and never shows or sends anything for the new one.
    bool start(const char *addr, std::uint16_t port, const char *token, const char *version, TokenFn fn,
               void *ctx) noexcept;
    // Leaves within about 100 ms even from a dial; the thread says "app closed" itself on its way out.
    void stop() noexcept;
    void pump() noexcept;
    // For tests and a tidy exit only: stop() and wait for the thread.
    void stop_and_wait() noexcept;
    bool running() const noexcept
    {
        return work_.wanted();
    }
    // A thread is still on its way out (or in): for tests.
    bool busy() const noexcept
    {
        return work_.busy();
    }
    CompanionView view() noexcept;
    // PS5Upload says something at least every 10 s (the status, its pings, the answers to this
    // app's pings). Nothing at all for this long: the computer is off, asleep or unplugged, and
    // the socket is let go (the screen says it is coming back instead of showing an old room).
    static constexpr unsigned kQuietMs = 35000;
    // Tests: a shorter wait.
    void set_quiet_ms(unsigned ms) noexcept
    {
        quiet_ms_.store(ms);
    }
    // For the next start(): a one-time grant from the helper (pairs without a code), and this
    // app's install id (the engine binds the pairing to it: an address change is no re-pair).
    void set_hello(const char *grant, const char *app_id) noexcept;

    // Intents (any thread). Each returns false when the socket is not up.
    bool pair() noexcept;
    bool decide(long long ask, bool allow) noexcept;
    bool kick(int player) noexcept;
    bool invite(bool fresh) noexcept;
    bool close_together() noexcept;
    bool set_switch(const char *key, const char *json_value) noexcept;
    // Play Rooms host controls (the design's 5 / 10.1), token-scoped to this console like decide.
    bool room_set(const char *key, const char *json_value) noexcept; // {"room": {key: value}}
    bool kick_block(int player, const char *block) noexcept;         // block: "room", "always" or null
    bool unblock(const char *tag) noexcept;
    bool mute(int player, bool voice, bool chat) noexcept;
    bool mute_all(bool on) noexcept;
    bool allow_group(long long ask) noexcept;                        // "Let all from that PS5 in"
    bool its_me(long long ask) noexcept;                             // the host's own device: Player 1
    bool seat(int player, int to) noexcept;                          // move to `to`; 1 give Player 1; 0 take it back
    bool ready_check() noexcept;                                     // "Ready?" for everyone in
    bool chat_quick(int id, int notice = 0) noexcept;
    bool chat_text(const char *text, int notice = 0) noexcept;      // a typed line, as the host
    // The room's chat as the host's engine keeps it (the doc's room.chat_log): chat_rev() bumps
    // on every change; chat_copy() takes the lines (new ones unread, those already there read).
    std::uint32_t chat_rev() const noexcept
    {
        return chat_rev_.load();
    }
    void chat_copy(chat::Log &out) noexcept;
    void chat_read() noexcept;
    bool keep_awake(const char *mode) noexcept;
    bool app_state(bool foreground) noexcept;
    // Viewers (13.0.8; the words are intents:: below). Each is sent only to a PS5Upload that
    // said it has viewers (the doc's `viewers_max`): an older one is sent nothing of these.
    bool to_watch(long long guest) noexcept;              // a player to watching
    bool give_seat(long long viewer, int to) noexcept;    // a viewer to Player `to` (2-4)
    bool viewer_pause(long long viewer, bool pause) noexcept;
    bool viewers_pause_all(bool pause) noexcept;
    bool viewer_talk(long long viewer, bool talk) noexcept;
    bool kick_viewer(long long viewer, const char *block) noexcept; // block: "room", "always" or null
    bool mute_viewer(long long viewer, bool voice, bool chat) noexcept;
    bool seat_ask_no(long long viewer) noexcept; // "not now" to their ask for a seat
    // Giving a player a PS5 user (13.1.11), sent only to a PS5Upload that takes it (the doc's
    // `assign_known`): `assign` gives player `guest` (by id) the user `user`; `read_users` has
    // the PS5's users read again (the doc's `users` follow).
    bool assign(long long guest, std::uint32_t user) noexcept;
    bool read_users() noexcept;
    // Quick Play (13.1.12): take a player's controller back (they stay and can watch), give it
    // back, every player's at once, or a new turn on the PS5's picker after theirs ran out.
    bool take_back(long long guest) noexcept;
    bool give_back(long long guest) noexcept;
    bool take_back_all() noexcept;
    bool retry_pick(long long guest) noexcept;
    // Host a room from the couch (13.0.10): `body` from host_start::intent. Sent only to a
    // PS5Upload that takes it (the doc's `can_host`); the view's `hosting` follows it.
    bool host_start(const char *body, std::size_t len) noexcept;
    void host_forget() noexcept; // the view's `hosting` back to nothing asked

    // The host's room voice on the TV (13.1.13, play_app.rs; only to a PS5Upload whose doc says
    // `host_voice`): `voice_link(true, notice)` puts this socket on the room's talk as the host
    // (asked again on every reconnect until `voice_link(false)`); the others' voices then come to
    // `voice_out` (set before start), and `room_mic` and `send_voice` go as a host page's do.
    // One host voice at a time: talk().mic_from says which of the host's devices has the mic.
    using VoiceFn = void (*)(std::uint8_t speaker, std::uint16_t seq, const std::uint8_t *opus, std::size_t len);
    void set_voice_out(VoiceFn fn) noexcept
    {
        voice_fn_.store(fn);
    }
    bool voice_link(bool on, int notice) noexcept;
    bool voice_wanted() const noexcept
    {
        return voice_want_.load();
    }
    bool room_mic(const char *word) noexcept; // "on", "off", "ptt_down", "ptt_up"
    bool send_voice(std::uint16_t seq, std::uint8_t level, const std::uint8_t *opus, std::size_t len) noexcept;
    // The room's voice as the engine tells the host ({"voice"}, {"comms"}, {"muted"},
    // {"comms_refused"}); `mic_from` "tv", "page" or "". talk_rev() bumps on each change.
    struct Talk
    {
        rooms::RoomState st;
        char mic_from[8] = {};
        unsigned frames_in = 0, frames_out = 0;
    };
    Talk talk() noexcept;
    std::uint32_t talk_rev() const noexcept
    {
        return talk_rev_.load();
    }

  private:
    // What one start() asked for. `next_` is the owner's (under lock_); the thread works on its
    // own copy (`cur_`), so a start() for another computer changes nothing under a running thread.
    struct Session
    {
        char addr[64] = {};
        std::uint16_t port = 0;
        char token[80] = {};
        char grant[72] = {};
        char app_id[40] = {};
        char version[24] = {};
        TokenFn token_fn = nullptr;
        void *ctx = nullptr;
    };
    static void *entry(void *self) noexcept;
    static bool cancelled(void *self) noexcept;
    void run() noexcept;
    void handle(const char *t, std::size_t n) noexcept;
    bool intent(const char *body) noexcept;
    bool viewer_intent(const char *body, std::size_t len) noexcept;
    bool send_intent(const char *body, std::uint32_t req = 0) noexcept; // req 0: the next one
    bool send_app_state(bool foreground, const char *version) noexcept;
    // The thread's: wanted, and still the session it was started for.
    bool live() const noexcept
    {
        return work_.keep() && gen_.load() == my_gen_;
    }
    // The thread's, before it writes view_: takes lock_ (the caller always unlocks); false when a
    // newer session owns the view.
    bool lock_mine() noexcept
    {
        pthread_mutex_lock(&lock_);
        return gen_.load() == my_gen_;
    }

    net::WsClient ws_;
    Worker work_;
    pthread_mutex_t lock_;
    CompanionView view_;
    Session next_;                        // under lock_
    Session cur_;                         // the thread's only
    std::uint32_t my_gen_ = 0;            // the thread's only: the session it runs
    std::atomic<std::uint32_t> gen_{0};   // bumps on every start()
    std::atomic<std::uint32_t> open_gen_{0}; // the session whose socket is up (0 none)
    char version_[24] = {};               // the owner's (app_state)
    std::atomic<std::uint32_t> req_{1};
    std::atomic<unsigned> quiet_ms_{kQuietMs};
    // the room's chat (under lock_; lines_ is the thread's parse buffer)
    chat::Log chat_;
    long long chat_last_id_ = -1;
    bool chat_primed_ = false;
    std::atomic<std::uint32_t> chat_rev_{0};
    // the host's room voice (talk_ under lock_)
    std::atomic<VoiceFn> voice_fn_{nullptr};
    std::atomic<bool> voice_want_{false};
    std::atomic<int> voice_notice_{0};
    Talk talk_;
    std::atomic<std::uint32_t> talk_rev_{0};
    void voice_bundle(const std::uint8_t *d, std::size_t n) noexcept;
    bool send_voice_link() noexcept; // the thread's, on every (re)connect

  public:
    // The doc's room.chat_log as read (oldest first).
    struct ChatLines
    {
        bool present = false;
        int n = 0;
        chat::Incoming line[chat::Log::kLines];
        bool host[chat::Log::kLines] = {};
    };
    // Merges a doc's chat lines into a log (for the thread and tests): lines newer than
    // `*last_id` are news (unread, shown for a few seconds); the first read is history. Returns
    // true when the log changed.
    static bool merge_chat(const ChatLines &in, chat::Log &log, long long *last_id, bool *primed,
                           std::uint64_t now_us) noexcept;

  private:
    ChatLines lines_;
};

bool parse_companion_doc(const char *text, std::size_t len, CompanionDoc &doc,
                         Companion::ChatLines *chat = nullptr) noexcept;

// The viewer intents as PS5Upload takes them (play_app.rs; a viewer is named by `id`, having no
// player number). Each writes the intent's body (what goes between the message's braces, before
// `req`) and returns its length; 0 when it did not fit.
namespace intents
{
std::size_t seat_watch(char *out, std::size_t cap, long long guest) noexcept;         // "seat":{"id":7,"to":"watch"}
std::size_t seat_viewer(char *out, std::size_t cap, long long viewer, int to) noexcept; // "seat":{"id":7,"to":2}
std::size_t viewer_pause(char *out, std::size_t cap, long long viewer, bool pause) noexcept;
std::size_t viewers_pause_all(char *out, std::size_t cap, bool pause) noexcept;       // "viewer":{"all":true,"pause":true}
std::size_t viewer_talk(char *out, std::size_t cap, long long viewer, bool talk) noexcept;
std::size_t kick_id(char *out, std::size_t cap, long long viewer, const char *block) noexcept;
std::size_t mute_id(char *out, std::size_t cap, long long viewer, bool voice, bool chat) noexcept;
std::size_t seat_ask_no(char *out, std::size_t cap, long long viewer) noexcept; // "viewer":{"id":9,"seat_ask":false}
std::size_t assign(char *out, std::size_t cap, long long guest, std::uint32_t user) noexcept; // "assign":{"id":7,"user":4096}
// "take_back" / "give_back" / "retry_pick": {"id":7}
std::size_t by_id(char *out, std::size_t cap, const char *kind, long long guest) noexcept;
} // namespace intents
} // namespace play
