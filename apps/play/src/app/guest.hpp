// PS5Upload Play - the guest: joining a friend's Play Together over the engine's guest socket
// (/api/join/ws). One thread talks to the engine; pictures and sound go to the sinks; the pad
// thread sends pad frames through send_pad().
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/chat.hpp"
#include "../core/proto.hpp"
#include "../core/quiet.hpp"
#include "../core/role.hpp"
#include "../core/rooms.hpp"
#include "../net/net.hpp"
#include "../net/route.hpp"

namespace play::json
{
class Doc;
class Writer;
} // namespace play::json

#include <atomic>
#include <cstdint>
#include <pthread.h>

namespace play
{
// What the guest does with what arrives. Called on the guest thread.
class GuestSinks
{
  public:
    virtual ~GuestSinks() = default;
    // A new picture stream starts (joined, or back after a reconnect).
    virtual void begin(bool hevc) = 0;
    virtual void end() = 0;
    virtual void video_header(const std::uint8_t *d, std::size_t n) = 0;
    // engine_us: the engine's time the picture was whole (timed video), else 0.
    virtual void video(const std::uint8_t *d, std::size_t n, std::uint64_t engine_us) = 0;
    virtual void audio_header(const std::uint8_t *d, std::size_t n) = 0;
    virtual void audio(std::uint16_t index, const std::uint8_t *d, std::size_t n) = 0;
    virtual void rumble(std::uint8_t left, std::uint8_t right) = 0;
    virtual void light(std::uint8_t r, std::uint8_t g, std::uint8_t b) = 0;
    // The picture waits for a keyframe (the session asks the engine, once a second at most).
    virtual bool wants_keyframe() = 0;
    // The report for the host's panel: `{"frames":...}` members (without braces).
    virtual void stats(char *out, std::size_t cap) = 0;
    // Room voice (docs/ROOMS.md): one speaker's 20 ms Opus frame, already the person's to hear.
    virtual void voice(std::uint8_t speaker, std::uint16_t seq, const std::uint8_t *opus, std::size_t len)
    {
        (void)speaker, (void)seq, (void)opus, (void)len;
    }
};

struct GuestView
{
    enum Phase : std::uint8_t
    {
        idle,
        connecting,
        asking,   // the host is being asked
        waiting,  // the host is starting their game again
        joined,
        reconnecting,
        refused,  // why
        ended,    // why: the engine's bye, "left", "lost"
        failed,   // why: could not reach the engine ("unreachable", "busy", "old_engine")
        name_taken, // someone in the room has this name: `suggest` (join again with it or another)
        password,   // the room wants its password (the knock's challenge came; none given yet)
    } phase = idle;
    char why[24] = {};
    char host[48] = {};    // the host's name, from status
    char engine[64] = {};  // addr:port
    int player = 0;
    int rtt_ms = -1;
    bool hevc = false;
    bool block_system = false;
    bool stream_seat = false;
    bool move_first = false;
    bool took_host = false;
    // no controller yet: the host has to choose the profile they play as (13.1.10)
    bool wait_profile = false;
    char plays_as[48] = {};
    char host_user[48] = {};
    // Quick Play (13.1.12, proto::GuestEvent): choosing who they are on the PS5's picker
    char pick[16] = {};
    int queue_pos = 0;
    int host_pick = 0;
    char free_guest[48] = {};
    // the PS5's picker (13.1.13, proto::GuestEvent): may be up for this player; the cursor on the
    // host's profile / a ✕ held back there; a free user given by the engine itself
    bool picker = false, guard_on_host = false, guard_blocked = false, auto_given = false;
    char guard_host[48] = {};
    std::uint32_t statuses = 0; // status messages heard (the picker's word comes with the first)
    char codec_warning[12] = {};
    std::uint64_t phase_since_us = 0;
    std::uint64_t pictures = 0, sounds = 0, pads_sent = 0;
    int delivery_ms = -1; // engine -> app time of the last picture, when the engine times them
    char friend_pass[48] = {}; // the host's engine remembers this PS5 ("Play again"), from joined
    // The way to the engine (docs/ROUTES.md, guest_route.cpp): its kind (route::Kind, -1 before
    // one is chosen) and tier (route::Tier), the backups kept and the best one's tier, the
    // changes so far, and the last change (when, why: "upgrade", "rescue", "lost").
    std::int8_t route = -1;
    std::uint8_t tier = 0;
    bool bridged = false;
    std::uint8_t backups = 0, backup_tier = 0;
    int route_rtt_ms = -1, route_jitter_ms = -1, route_loss = -1;
    int route_switches = 0;
    std::uint64_t route_changed_us = 0;
    char route_why[12] = {};
    char bridge_at[64] = {}; // this home's PS5Upload (addr:port), when a join through it failed
    // Play Rooms (docs/ROOMS.md)
    char suggest[40] = {};   // name_taken: the name the host engine offers ("Sam (2)")
    int tries_left = -1;     // refused "password": tries left
    char lobby[24] = {};     // the host's lobby on the hub (joined), for Your friends' rooms
    char token[80] = {};     // the resume token (kept on disk: back after the host restarts)
    rooms::RoomState room;   // the room push
    std::uint32_t chat_rev = 0; // bumps on every chat line (Guest::chat_log() has them)
    int chat_unread = 0;
    char chat_note[12] = {};   // the engine's last chat note ("slow", "off", "muted")
    std::uint64_t chat_note_us = 0;
    unsigned voice_in = 0, voice_out = 0; // frames heard / sent
    // Viewers (13.0.8; core/role.hpp): this join asked to watch; the role the host's engine says
    // (and its last change, for the words on the TV); the engine knows viewers at all.
    bool asked_watch = false;
    role::State role;
    bool engine_viewers = false;
    role::SeatAsk seat; // the last answer to ask_seat() (13.0.10)
};

// How a join goes beyond the code (docs/EASY_JOIN.md): an invite link's key, a friend pass, asking
// to be remembered, this app's waiting room, and the guest socket's path when the host's engine is
// served under a prefix.
struct JoinExtras
{
    char invite[132] = {};
    char again[48] = {};
    bool remember = true;
    char inbox_room[24] = {};
    char inbox_hub[64] = {};
    char path[80] = {}; // "" = /api/join/ws
    // The invite key the hello carries on the bridge way only (docs/ROUTES.md §6): Play again
    // through this home's PS5Upload asks with the host's last internet invite, because an engine
    // takes no friend pass from an internet room. Unused when `invite` is set.
    char bridge_invite[132] = {};
    // Play Rooms (docs/ROOMS.md): this PS5's device id (base64url), how the join was found
    // ("rooms", "friends", "nearby", "again"; "" = an invite or a code), and the room's password
    // and key for a sealed knock (the challenge comes from the engine).
    char device[32] = {};
    char via[12] = {};
    char password[260] = {};
    char pk[100] = {};
    // Many controllers (integration design (d)): a seat without picture or sound in the group of
    // the player already in (its resume token).
    bool no_media = false;
    char group[80] = {};
    // Coming back to a game after this app was closed (a host restart, a crash): the resume token.
    char resume[80] = {};
    // Asks to watch, not to play (13.0.8). Set only for a room whose engine lists "viewers" (its
    // card or its preview said so): an older engine would seat the asker as a player.
    bool viewer = false;
    // The hub this app's own way across the internet signals through (Way::rtc, docs/ROUTES.md):
    // the waiting room's hub, ws:// or wss://. "" = none.
    char hub[128] = {};
    // A room found on the hub by its code (docs/ROOM_CODES.md): the code, upper case, in the knock
    // (`"code"`, next to the password when one is asked) for the host's engine to check. "" none.
    char room_code[8] = {};
};

// A hub error while joining a room on the hub (PROTOCOL.md Rooms › Knocks): retry the knock after
// the hub's wait (rate_limited while knocking), ignore (knock_pending, not_approved: the socket
// stays), not_listed (knocks_off, no_lobby: the room takes no knocks), or the end of this way.
enum class HubError : std::uint8_t
{
    retry,
    ignore,
    not_listed,
    fatal,
};
HubError hub_error(const char *why, bool knocking) noexcept;
// A hub error that ends this way, as the guest's failure word (app.cpp says it): `no_room`,
// `room_full`, `too_many_seats` (13.1.10: too many guests from this network), else `hub`.
const char *hub_fail_why(const char *why) noexcept;
// A knock's "no" (data.knock == "no"): its why, the password tries left (`tries_left`, else the
// older `left`; -1 none) and, for name_taken, the name the engine offers (`suggest`).
void read_knock_no(const json::Doc &d, int obj, char *why, std::size_t why_cap, int *tries_left, char *suggest,
                   std::size_t suggest_cap) noexcept;

// The knock this app makes on a room's lobby (PROTOCOL.md "Knocks"): its JSON object into w. A
// room found by its code (x.room_code) knocks as `"via":"code"` with `"code":true`: the code itself
// goes only inside the sealed answer to the engine's challenge (docs/ROOM_CODES.md).
void knock_object(json::Writer &w, const JoinExtras &x, const char *name, const char *version,
                  const char *resume = nullptr) noexcept;

class Guest
{
  public:
    Guest(GuestSinks &sinks, std::uint8_t *msg_buf, std::size_t msg_cap) noexcept;
    // Starts joining (code: 6 characters, or "" for a nearby join). False while one runs.
    bool start(const char *addr, std::uint16_t port, const char *code, const char *name,
               const char *version) noexcept;
    // For the next start(): see JoinExtras (kept until set again).
    void set_extras(const JoinExtras &x) noexcept
    {
        extras_ = x;
    }
    // Leaves (tells the host) and stops; returns at once.
    void leave() noexcept;
    // Waits for the thread to end (after leave(), or once it ended by itself).
    void join() noexcept;
    bool running() const noexcept
    {
        return running_.load();
    }
    GuestView view() noexcept;
    // From the pad thread while joined; false when it could not go (not joined, socket gone, or
    // this guest watches: a viewer's controller never reaches the game, core/role.hpp).
    bool send_pad(const proto::PadState &s) noexcept;
    // The console came back to the front after its sockets were let go: reconnect now.
    void nudge() noexcept
    {
        nudge_.store(true);
    }
    // The ways to the engine, best checked at connect and kept as backups during play
    // (docs/ROUTES.md). Set before start(); none: only start()'s address. Copied.
    void set_routes(const route::Candidate *c, int n) noexcept;
    // The way in use now (false: no ways were set, or none picked yet): "Back to game" goes back
    // the same way.
    bool route_in_use(route::Candidate &out) noexcept;
    // While in a game the host's engine says something every second (the status, its pings, the
    // answers to this app's pings). Nothing at all for this long: the computer is off, asleep or
    // unplugged, and the session comes back with its token (or ends as lost) instead of holding
    // a still picture for as long as the system keeps the dead socket.
    static constexpr unsigned kQuietMs = 12000;
    // Tests: a shorter wait.
    void set_quiet_ms(unsigned ms) noexcept
    {
        quiet_ms_.store(ms);
    }
    // Testing: let the socket go as a suspend does (the session then comes back with its token).
    void drop_socket() noexcept
    {
        ws_.close();
    }

    // Play Rooms (any thread): chat, the mic, voice frames, the ready answer. False when not joined.
    bool send_quick(int id) noexcept;
    bool send_text(const char *text) noexcept; // cleaned here (chat.hpp); false when rate-limited
    bool send_mic(const char *state) noexcept;  // "on", "off", "ptt_down", "ptt_up"
    bool send_voice(std::uint16_t seq, std::uint8_t level, const std::uint8_t *opus, std::size_t len) noexcept;
    // The password for a room that asked for it (phase password): sealed and sent.
    bool send_password(const char *pw) noexcept;
    // {"notice": n} once the responsibility notice is accepted; {"flag": sid}: "Tell the host".
    bool send_notice(int version) noexcept;
    // {"release": 1}: this player's place is freed, the picture and sound stay for the others
    // from this PS5 (integration design (d), item 3). The pad stops going.
    bool release() noexcept;
    bool send_flag(int sid) noexcept;
    bool send_ready() noexcept; // {"ready": true} in the host's ready check
    // {"seat_ask": true}: a viewer asks the host for a seat (13.0.10). False unless this guest
    // watches in a room whose engine named the role. The answer lands in view().seat.
    bool ask_seat() noexcept;
    // A copy of the chat (the guest thread adds to it).
    void chat_copy(chat::Log &out) noexcept;
    void chat_read() noexcept;

  private:
    static void *entry(void *self) noexcept;
    void run() noexcept;
    bool connect_and_hello(bool resume) noexcept;
    std::size_t make_hello(char *out, std::size_t cap, bool resume, int way) noexcept;
    void handle_text(const char *t, std::size_t n) noexcept;
    void handle_binary(const std::uint8_t *d, std::size_t n) noexcept;
    void set_phase(GuestView::Phase p, const char *why) noexcept;

    // guest_route.cpp: the ways (docs/ROUTES.md)
    bool route_open(net::WsClient &ws, int way, int *status) noexcept;
    bool route_is_bridge(int way) noexcept; // -1: the one in use
    // guest_rtc.cpp: this app's own way across the internet (the hub, the knock, the channel)
    bool route_open_rtc(net::WsClient &ws, const route::Candidate &c, int way) noexcept;
    bool route_is_rtc(int way) noexcept; // -1: the one in use
    // A failed join on the app's own internet way: the bridge to try next, -1 none (or the
    // failure was one the bridge would meet too).
    int route_rtc_fallback() noexcept;
    // Let in by a knock whose "ok" named the host's home network (`lan`) or Tailscale (`ts`)
    // address (docs/ROOM_CODES.md): the guest socket opened there instead (lan first), that way
    // then the one in use. False: neither answered (or none was named).
    bool knock_direct(net::WsClient &ws, const char *lan, const char *ts) noexcept;
    // The knock this app makes on a room's lobby (PROTOCOL.md "Knocks"), for the rtc way and the
    // bridge's v2 ask: its JSON object into w.
    void knock_json(json::Writer &w) noexcept;
    // One knock answer from the host (data.knock): 0 keep going, 1 let in (token kept), -1 refused
    // (why set). A challenge is sealed with `gid` and sent with send(); "wait" sets asking.
    using KnockSend = bool (*)(void *arg, const char *json);
    int knock_answer(const json::Doc &d, int obj, const char *gid, KnockSend send, void *arg, char *why,
                     std::size_t why_cap, bool *extend) noexcept;
    void route_pick() noexcept;
    void route_tick(std::uint64_t now) noexcept;
    void route_switch_step() noexcept; // the route thread's half of a change of way
    bool route_settle() noexcept;      // the old socket closed during a change: wait for its end
    bool replaced_by_own_switch() noexcept;
    void route_sent(std::uint32_t id) noexcept;
    void route_answer(std::uint32_t id) noexcept;
    void route_picture(std::uint64_t engine_us) noexcept;
    void route_heard() noexcept;
    void route_status(const char *t, std::size_t n) noexcept;
    void route_lost(const char *why) noexcept;
    void route_stats(char *out, std::size_t cap) noexcept;
    void route_view() noexcept;
    void route_stop() noexcept;
    static void *route_entry(void *self) noexcept;
    void route_main() noexcept;

    GuestSinks &sinks_;
    net::WsClient ws_;
    pthread_t thread_{};
    pthread_mutex_t lock_;
    std::atomic<bool> running_{false}, stop_{false}, leave_{false}, nudge_{false};
    GuestView view_;
    char addr_[64] = {};
    std::uint16_t port_ = 0;
    char code_[8] = {};
    char name_[48] = {};
    char version_[24] = {};
    char token_[80] = {};
    JoinExtras extras_;
    std::atomic<bool> joined_{false}, raw_pad_{false};
    std::atomic<std::uint32_t> pad_seq_{1};
    proto::KeyframeAsk key_ask_;
    std::uint64_t dropped_at_ = 0;
    // engine clock vs ours (timed video): offset = engine_us - our µs at the pong's middle
    bool have_offset_ = false;
    std::int64_t offset_us_ = 0;
    std::uint64_t ping_sent_us_ = 0;
    // the ways (guest_route.cpp); sel_ under route_lock_
    route::Selector sel_;
    pthread_mutex_t route_lock_;
    int n_routes_ = 0;
    std::atomic<int> switch_to_{-1};
    std::atomic<bool> route_run_{false};
    pthread_t route_thread_{};
    std::int64_t last_skipped_ = -1;
    int lost_tries_ = 0;
    // A change of way in flight (make before break, docs/ROUTES.md §4): the guest thread asks
    // (sw_open), the route thread opens the new way, says hello with the token and waits for
    // "joined" (sw_wait → sw_ready or sw_failed); the guest thread then takes the new socket over
    // or counts the failure (sw_backoff_, under route_lock_). The picture goes on through the old
    // socket meanwhile.
    enum : int
    {
        sw_idle,
        sw_open,
        sw_wait,
        sw_ready,
        sw_failed
    };
    std::atomic<int> sw_state_{sw_idle};
    int sw_to_ = -1;
    char sw_why_[12] = {};
    char sw_hello_[768] = {};
    char sw_joined_[512] = {};
    std::size_t sw_joined_n_ = 0;
    std::uint64_t sw_t0_ = 0;
    std::uint64_t sw_failed_at_ = 0;
    route::SwitchBackoff sw_backoff_;
    // The engine gave the seat to the new way's socket (the old one heard "replaced"): a change
    // that then fails comes back with the token, it never ends the game.
    bool old_replaced_ = false;
    // why the last try through this home's PS5Upload failed ("" none): the bridge's own reason,
    // "old" (no /api/join/bridge there: older than 13.0.0) or "unreachable"
    char bridge_why_[16] = {};
    char bridge_at_[64] = {};
    // why the last try over this app's own internet way failed ("" none): rtc's own reason
    // (`hub`, `no_room`, `room_full`, `too_many_seats`, `mismatch`, `offer`, `no_direct`, `udp`, `knock_<why>`,
    // `password`)
    char rtc_why_[24] = {};
    std::size_t msg_cap_ = 0;
    // Play Rooms
    chat::Log chat_;
    chat::Rate chat_rate_;
    char challenge_[48] = {};
    char room_pk_[100] = {};
    bool host_restarting_ = false; // the engine said "waiting": its session restarts (a longer window)
    std::atomic<bool> released_{false};
    std::atomic<unsigned> quiet_ms_{kQuietMs};
    // The role as the senders read it (any thread): watching, and let to talk. view_.role has
    // the whole of it.
    std::atomic<bool> watching_{false}, may_talk_{false};
    bool may(role::Up what) const noexcept;
    void take_role(const proto::GuestEvent &e) noexcept;
    void handle_room_text(const char *t, std::size_t n) noexcept;
    bool seal_and_send(const char *pw) noexcept;
};
} // namespace play
