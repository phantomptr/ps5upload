// PS5Upload Play - the waiting room (docs/EASY_JOIN.md): while the home screen is up, the app hosts
// a room on the signalling hub (protocol v1, bound to a secret kept in room.txt) and shows its QR
// code and its console code (13.1.13). A phone that scanned it, or typed the console code, or a
// host's PS5Upload ("Send invite"), joins the room and hands over an invite link (sealed to this
// launch's console key when the phone has it); the app answers and the screen starts the join.
//
// Hub load is kept small (owner rule): the room is open only while armed (the home screen: a
// stretch of kOpenForUs, renewed while the screen shows, so it lapses only when the app stopped
// drawing it), the app sends nothing but `host`, `ccode` (a hub that offers it: once per link and
// per new code), its answers and `leave`, and the hub's pings keep it; the link closes when the
// screen goes or the time is up.
//
// This is the app's only long-lived connection to the hub (net::HubLink). Playing over the
// internet opens a second one for the introduction only (app/guest_rtc.cpp), or, through the
// bridge, this home's PS5Upload talks to the hub (docs/ROUTES.md §6).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/hubs.hpp"
#include "../core/invite.hpp"
#include "../core/quiet.hpp"
#include "../net/hub.hpp"
#include "../net/net.hpp"

#include <atomic>
#include <cstdint>
#include <pthread.h>

namespace play
{
class WaitingRoom
{
  public:
    static constexpr std::uint64_t kOpenForUs = 30ull * 60 * 1000000; // per stretch (renewed while shown)
    static constexpr const char *kHubUrl = hubs::kOfficialUrl;
    // The hub it uses (the app's own internet way signals through the same one).
    const char *url() const noexcept
    {
        return url_;
    }
    static constexpr const char *kPage = "https://ps5upload.phantomptr.com/join/";

    struct View
    {
        enum State : std::uint8_t
        {
            off,        // not armed (or its time is up)
            connecting,
            ready,      // the QR works
            offline,    // the hub can't be reached (retrying)
        } state = off;
        char room[23] = {};
        char hub_host[64] = {};
        char qr[260] = {}; // the QR code's link (with the console key: about 250 characters)
        bool expired = false; // the stretch ran out: arm again to show it
        // The console code once the hub took it (13.1.13): raw and as shown ("7KM-29P"). Empty
        // while it isn't (a hub without console codes, offline, a new one on its way).
        char code[8] = {};
        char code_show[8] = {};
    };

    WaitingRoom() noexcept
    {
        pthread_mutex_init(&lock_, nullptr);
    }
    WaitingRoom(const WaitingRoom &) = delete;
    WaitingRoom &operator=(const WaitingRoom &) = delete;
    // secret_path: where the room's secret is kept (made on first use). hub_url: "" for kHubUrl.
    void init(const char *secret_path, const char *hub_url) noexcept;
    // Another hub chosen in Settings (#1166): the room leaves the last hub and opens on this one
    // (when it is armed); the same room id and console code go with it. Main thread only.
    void set_hub(const char *hub_url) noexcept;
    // Opens the room (now, for kOpenForUs, with a new console code) / closes it. Armed already:
    // renews its stretch (the home screen calls it each frame while it shows).
    void arm() noexcept;
    void disarm() noexcept;
    // Its stretch ran out (armed, then the time passed without the screen renewing it: the app
    // was not drawing, e.g. in the background): the screen offers it again with △ instead of
    // opening it again by itself.
    bool lapsed() const noexcept
    {
        const std::uint64_t until = armed_until_.load();
        return until && until <= net::now_us();
    }
    View view() noexcept;
    // An invite handed over (and its routes probed), oldest first; false when none.
    bool take(invite::Invite &out) noexcept;
    // While true, hand-offs are answered "busy" (playing, or a join already on its way).
    void set_busy(bool b) noexcept
    {
        busy_ = b;
    }
    // Whether this home has a PS5Upload the app can play an internet invite through (the bridge,
    // docs/ROUTES.md §6): such an invite is then answered yes even when nothing direct reaches it.
    void set_bridge(bool b) noexcept
    {
        bridge_ = b;
    }
    void stop() noexcept;
    // The hub pings a room it has not heard from every 20 s. Nothing at all for this long: the
    // link is dead (the network changed under it) though nothing closed it, and the room is
    // opened again, so the code on the TV is not one that no longer works.
    static constexpr unsigned kQuietMs = 65000;
    // Tests: a shorter wait.
    void set_quiet_ms(unsigned ms) noexcept
    {
        quiet_ms_.store(ms);
    }
    // The room this app hosts and its hub's host: for the hello's `inbox`, so a host can send an
    // invite later. Empty until init().
    const char *room() const noexcept
    {
        return room_;
    }
    const char *hub_host() const noexcept
    {
        return hub_host_;
    }
    // Picks the direct route the app can reach (probes each), into inv.routes[0]; false: none.
    // Blocking (a second or two per route): the room's thread calls it.
    static bool pick_route(invite::Invite &inv) noexcept;

  private:
    static void *main(void *self) noexcept;
    void run() noexcept;
    void session() noexcept;
    void answer(net::HubLink &l, const char *gid, bool ok, const char *why) noexcept;
    // A new console code when it is due (or `fresh`) and the hub offers codes: sent as `ccode`.
    void send_code(net::HubLink &l, bool fresh) noexcept;
    void show_code(bool on) noexcept;

    pthread_t thread_{};
    pthread_mutex_t lock_;
    std::atomic<bool> run_{false}, busy_{false}, bridge_{false};
    // Armed from off: the next look makes a new console code.
    std::atomic<bool> fresh_code_{true};
    // The console key (this launch only) and the console code; the room's thread only.
    std::uint8_t sk_[32] = {};
    char pk_[90] = {};
    invite::ConsoleCode code_;
    bool ccode_cap_ = false; // this link's hub offers console codes
    int ccode_pending_ = 0;  // `ccode` sent, not answered yet
    std::atomic<std::uint64_t> armed_until_{0};
    std::atomic<unsigned> quiet_ms_{kQuietMs};
    std::atomic<unsigned> hub_gen_{0}; // set_hub: the session on the last hub ends
    View view_;
    // url_ and hub_host_: written by the main thread under lock_ (set_hub), read there freely and
    // by the room's thread under lock_.
    char url_[128] = {};
    char secret_[48] = {};
    char room_[23] = {};
    char hub_host_[64] = {};
    char nonce_[24] = {};
    invite::Invite queue_[2];
    int queued_ = 0;
};
} // namespace play
