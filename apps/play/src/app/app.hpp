// PS5Upload Play - the app: screens, controller navigation, and the guest and host roles.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/chat.hpp"
#include "../core/friends.hpp"
#include "../core/hubs.hpp"
#include "../core/invite.hpp"
#include "../core/resume.hpp"
#include "../core/rooms.hpp"
#include "../core/seats.hpp"
#include "../core/settings.hpp"
#include "../core/textkb.hpp"
#include "../core/voice.hpp"
#include "../core/worker.hpp"
#include "../net/net.hpp"
#include "../ui/canvas.hpp"
#include "../ui/strings.hpp"
#include "companion.hpp"
#include "helper.hpp"
#include "host_start.hpp"
#include "guest.hpp"
#include "rooms_net.hpp"
#include "stay.hpp"
#include "waiting_room.hpp"

#include <atomic>
#include <cstdint>
#include <pthread.h>

namespace play
{
class App
{
  public:
    enum class Screen : std::uint8_t
    {
        home,
        pick,     // which computer
        way,      // code or nearby
        code,     // code keyboard
        address,  // address keypad
        joining,  // connecting / asking / result
        playing,
        host,
        settings,
        // Play Rooms (docs/ROOMS.md): rooms_ui.cpp, room_host.cpp
        rooms,    // the Join list: friends' rooms, shared with you, nearby, public rooms
        details,  // one room's Details
        filter,   // the Join list's filter sheet
        keyboard, // the on-screen keyboard (a password, a name, a chat line, a game)
        notice,   // the responsibility notice (once)
        thanks,   // Thanks & Support
        welcome,  // the first-run guide
        help,     // the controls
        confirm,  // an ending or loosening action, said in words first
        menu,     // the host's player menu / blocked list
        terms,    // terms and privacy (from the notice's △)
        host_start, // "Host a room": the room's settings, then Remote Play and the room in one go
        assign,     // "Choose a user": the host gives a waiting player one of the PS5's users
        host_chat,  // the room's chat as its host (My room's Chat, chat_panel.cpp)
        hubs,       // Settings › Rooms hub: the hubs this app knows, the one in use (#1166)
    };

    App(const char *version, ui::Image bg, ui::Image logo) noexcept;
    void load_settings() noexcept;
    // Uses a language ("" = the PS5's own), as Settings does.
    void set_language(const char *code) noexcept;
    // One frame: input, state, drawing. `ui` is the full-screen picture, `layer` the overlay.
    void frame(std::uint64_t now_us, std::uint32_t *ui, std::uint32_t *layer) noexcept;
    // Commands from the dev file (`join ADDR PORT CODE`, `nearby ADDR PORT`, `host ADDR PORT`,
    // `pick`, `pickhost`, `pair`, `drop`, `leave`, `home`, `exit`).
    void command(const char *line) noexcept;

    // For screenshots on a computer: show a screen with made-up state.
    struct Fake
    {
        bool on = false;
        GuestView guest;
        CompanionView host;
        int found = 0;
        net::Answer answers[4];
        bool picture = false;
        float ps = 0, leave = 0;
        int helper_present = -1;
        helper::Rp rp;
        helper::Pin pin;
        WaitingRoom::View room; // the home screen's phone code
        // Play Rooms
        RoomsNet::View rooms;
        chat::Log chat;
        bool overlay = false; // the in-game Room menu open
        bool mic_on = false;
        int notice_accepted = -1; // -1: as the settings say
        bool code_watch = false;   // the enter-code screen's "Watch only"
        bool filter_watch = false; // the Rooms filter's "Can watch"
        int rooms_tab = -1;        // the Join list's tab: 0 Public, 1 Private, -1 as it is
        bool ps_card_done = false; // the big "To press PS" card was done once on this PS5
        bool pad_help = false;     // the Controls card open
        bool chat_open = false;    // chat open over the game
    };
    void fake(Screen s, const Fake &f) noexcept
    {
        fake_ = f;
        screen_ = s;
        sel_ = 0;
        depth_ = 0;
        kept_ = stay::Kept{};
        kept_lost_us_ = 0;
        join_left_ = stay::Kept{};
        join_restoring_ = false;
        join_bar_ = 0;
        note_until_ = 0; // a note from an earlier screen's presses is not this one's
        dirty_ = true;
        ov_open_ = f.overlay;
        ov_sel_ = f.overlay && ready_pending(f.guest.room) ? kOvReady : 0;
        rv_ = f.rooms;
        mic_on_ = f.mic_on;
        code_watch_ = f.code_watch;
        filter_.watch = f.filter_watch;
        if (f.rooms_tab >= 0)
            rooms_tab_ = f.rooms_tab ? rooms::Tab::priv : rooms::Tab::pub;
        if (f.notice_accepted >= 0)
            settings_.notice = f.notice_accepted;
        settings_.ps_card_done = f.ps_card_done;
        pad_help_open_ = f.pad_help;
        cp_ = ChatPanel{};
        cp_.open = f.chat_open;
        cp_.host = s == Screen::host_chat;
        if (cp_.host)
            cp_.open = true;
    }
    // For screenshots: the keyboard, the confirm dialog, the welcome page, the host's tab.
    void fake_keyboard(const char *title, const char *text, bool secret) noexcept;
    void fake_confirm_close() noexcept;
    // For screenshots: the hubs list (Settings › Rooms hub), and the ask for an invite's hub.
    void fake_hubs(const hubs::List &l, int sel) noexcept
    {
        hubs_ = l;
        sel_ = sel;
    }
    void fake_hub_ask(const invite::Invite &inv) noexcept
    {
        join_invite(inv);
        depth_ = 0;
    }
    // For screenshots: another controller on this PS5 (state 0 idle, 1 asking, 2 playing, 3 away).
    void fake_seat(int user, const char *name, int state, int player) noexcept
    {
        seats_.pad(user, name, true, 1);
        if (state >= 1)
        {
            seats_.hold(user, true, 1);
            seats_.hold(user, true, 2000001);
        }
        if (state >= 2)
            seats_.joined(user, player, "t");
        if (state == 3)
            seats_.pad(user, name, false, 2000002);
    }
    void fake_page(int welcome_page, int host_tab) noexcept
    {
        welcome_page_ = welcome_page;
        host_tab_ = host_tab;
    }
    // For screenshots: a player's menu on the host's TV.
    void fake_player_menu(long long guest) noexcept
    {
        menu_guest_ = guest;
        menu_blocked_ = false;
        menu_viewer_ = false;
        menu_act_ = -1;
        sel_ = 0;
    }
    // For screenshots: "Choose a user" for this player on the host's TV.
    void fake_assign(long long guest) noexcept
    {
        assign_guest_ = guest;
        assign_user_ = 0;
        assign_picked_ = false;
        sel_ = 0;
    }
    // For screenshots: a viewer's menu on the host's TV.
    void fake_viewer_menu(long long viewer) noexcept
    {
        fake_player_menu(viewer);
        menu_viewer_ = true;
    }
    // For screenshots: "Host a room" with these choices, the cursor on row `sel`.
    void fake_host_start(const host_start::Plan &p, int sel, bool viewers_note_seen) noexcept
    {
        hs_ = p;
        hs_sel_ = sel;
        settings_.viewers_note = viewers_note_seen;
        hs_note_ = !viewers_note_seen && p.viewers > 0;
    }
    // For screenshots: a button press, as the controller gives it.
    void fake_press(std::uint32_t pressed, std::uint64_t now) noexcept
    {
        on_input(pressed, 0, now);
    }
    // For screenshots and their checks: where the cursor is.
    Screen fake_screen() const noexcept
    {
        return screen_;
    }
    int fake_sel() const noexcept
    {
        return sel_;
    }
    // The short line under the screen, while it shows ("" when none).
    const char *fake_note() const noexcept
    {
        return note_until_ ? note_ : "";
    }
    // For screenshots and their checks: the Join list read again (a refresh), the cursor and all
    // as they are; and opening the Join list as Home's row does.
    void fake_rooms(const RoomsNet::View &v) noexcept
    {
        fake_.rooms = v;
        rv_ = v;
    }
    void fake_open_rooms() noexcept
    {
        open_rooms();
    }
    // The key of the Join list's row under the cursor ("card|<room>", "locked|<lid>", "row3").
    void fake_join_key(char *out, std::size_t cap) noexcept;
    void draw(std::uint32_t *ui, std::uint32_t *layer, std::uint64_t now_us, bool *show_ui, int *top,
              int *bottom) noexcept;

  private:
    // Navigation
    void go(Screen s) noexcept;
    void back() noexcept;
    void on_input(std::uint32_t pressed, std::uint32_t held, std::uint64_t now) noexcept;
    void input_home(std::uint32_t p) noexcept;
    void input_pick(std::uint32_t p) noexcept;
    void input_way(std::uint32_t p) noexcept;
    void input_code(std::uint32_t p) noexcept;
    void input_address(std::uint32_t p) noexcept;
    void input_joining(std::uint32_t p) noexcept;
    void input_host(std::uint32_t p) noexcept;
    void input_settings(std::uint32_t p) noexcept;
    void input_hubs(std::uint32_t p) noexcept;

    // Actions
    void start_join(const char *code) noexcept;
    void start_host() noexcept;
    void stop_host() noexcept;
    void host_pump() noexcept;
    void leave_game() noexcept;
    void save() noexcept;
    void apply_language() noexcept;
    int language_ = 0; // the language in use (ui::i18n index)
    void remember_current() noexcept;
    // The companion's thread hands a pairing token over here; the main thread keeps it
    // (take_tokens): the settings and their file are the main thread's only.
    static void on_token(const char *addr, std::uint16_t port, const char *token, void *ctx) noexcept;
    struct TokenNote
    {
        char addr[64] = {};
        std::uint16_t port = 0;
        char token[80] = {};
    };
    pthread_mutex_t token_lock_;
    TokenNote tokens_[4];
    int n_tokens_ = 0;
    void take_tokens() noexcept;

    // This console's helper (Remote Play readiness and PIN), watched while the host screen is up.
    struct HelperState
    {
        int present = -1; // -1 not asked yet, 0 not running, 1 running
        bool rp_known = false;
        helper::Rp rp;
        helper::Pin pin;
        char error[96] = {};
        std::uint64_t paired_until_us = 0; // "paired" shows this long
    };
    static void *helper_main(void *self) noexcept;
    HelperState helper_state() noexcept;
    Worker helper_work_; // its thread is never waited for (an HTTP ask takes up to 1.5 s)
    pthread_mutex_t helper_lock_;
    HelperState helper_;
    HelperState helper_view_; // this frame's copy (the main thread's)
    std::uint64_t rp_confirm_until_ = 0;
    void refresh_helper_view() noexcept;

    // Discovery runs on its own thread while the pick screen is up.
    static void *discovery_main(void *self) noexcept;
    void start_discovery() noexcept;

    // ---- Play Rooms (docs/ROOMS.md) ----
    // rooms_ui.cpp: the Join list, Details, filter, keyboard, notice, Thanks, welcome, help
    struct JoinItem
    {
        enum Kind : std::uint8_t
        {
            card,
            more,    // the next page
            retry,   // the list didn't come: try again
            code,    // Enter a code (the bar above the list, always the first two rows)
            address, // Type an address
            locked,  // a private or Friends room's locked card: never joinable (`l`, no room id)
        } kind = card;
        rooms::Card c;
        rooms::Locked l;
    };
    // The Join list's rows: [Enter a code][Type an address] (the bar), then the tab's own: Public,
    // the cards by group; Private, the locked cards; then "More rooms" or "Try again".
    static constexpr int kJoinBar = 2;
    int join_items(JoinItem *out, int cap) noexcept;
    // Back on the Join list after leaving it: the row it was on, once the list is there.
    void join_restore(const JoinItem *items, int n) noexcept;
    void open_rooms() noexcept;
    // The Join list's other tab (L2/R2): its own list, asked for at once; the cursor on the bar.
    void switch_rooms_tab(rooms::Tab t) noexcept;
    // The list on show is this tab's (a switch shows "Getting the rooms…" until its list comes).
    bool rooms_list_is_tab() const noexcept;
    void input_rooms(std::uint32_t p) noexcept;
    void input_details(std::uint32_t p) noexcept;
    void input_filter(std::uint32_t p) noexcept;
    void back_from_filter() noexcept;
    // back() landed on home or the Join list: the cursor goes to the row `was` (kept there).
    void settle_back(const stay::Kept &was) noexcept;
    void input_keyboard(std::uint32_t p, std::uint32_t held) noexcept;
    void input_notice(std::uint32_t p) noexcept;
    void input_thanks(std::uint32_t p) noexcept;
    void input_welcome(std::uint32_t p) noexcept;
    void input_help(std::uint32_t p) noexcept;
    void input_terms(std::uint32_t p) noexcept;
    void input_confirm(std::uint32_t p) noexcept;
    void input_menu(std::uint32_t p) noexcept;
    void draw_rooms(ui::Canvas &c) noexcept;
    void draw_card(ui::Canvas &c, int x, int y, int w, int h, bool sel, const rooms::Card &k) noexcept;
    void draw_locked(ui::Canvas &c, int x, int y, int w, int h, bool sel, const rooms::Locked &l) noexcept;
    void draw_details(ui::Canvas &c) noexcept;
    void draw_details_panel(ui::Canvas &c, int x, int y, int w, const rooms::Card &k, bool full) noexcept;
    void draw_filter(ui::Canvas &c) noexcept;
    void draw_keyboard(ui::Canvas &c) noexcept;
    void draw_notice(ui::Canvas &c) noexcept;
    void draw_thanks(ui::Canvas &c) noexcept;
    void draw_welcome(ui::Canvas &c) noexcept;
    void draw_help(ui::Canvas &c) noexcept;
    void draw_terms(ui::Canvas &c) noexcept;
    void draw_confirm(ui::Canvas &c) noexcept;
    void draw_menu(ui::Canvas &c) noexcept;
    // 4 bars for a tier (4 Excellent ... 1 Poor, 0 none); hollow = an estimate. Returns the width.
    static int draw_bars(ui::Canvas &c, int x, int y, int bars, bool hollow) noexcept;
    // Joining a card from the Join list: the notice, a password, then the knock. `watch`: the
    // person picked "Watch" (13.0.8); with the seats full and a place to watch free, ✕ watches
    // by itself (rooms::doors).
    void choose_card(const rooms::Card &k, bool watch = false) noexcept;
    // `password`: what was typed for this card just now ("" = none); never an earlier room's.
    void join_card(const rooms::Card &k, const char *password = "", bool watch = false) noexcept;
    // The card with what its host's preview says about viewers, when Details has read it.
    rooms::Card card_now(const rooms::Card &k) const noexcept;
    // The keyboard for a purpose; done_keyboard() acts on what was typed.
    enum class Kb : std::uint8_t
    {
        password,
        name,
        chat,
        game,
        room_name,
        room_pw,
        host_pw, // "Host a room"'s password (kept in the plan until Start)
        hub_name, // Settings › Rooms hub › Add a hub: its name, then
        hub_addr, // its address (https://…)
    };
    void open_keyboard(Kb why, const char *title, const char *text, int max_chars, bool secret) noexcept;
    void done_keyboard() noexcept;
    // What waits for the notice to be accepted.
    enum class Pending : std::uint8_t
    {
        none,
        join_card,
        details,
        mic,
        chat,
        make_public,
        chat_on,
        host_start, // "Host a room"'s Start with a Public room
        host_mic,   // My room's "My mic" (the host's own voice on the TV)
    };
    // True when the notice is accepted (or not needed); else it is shown, `then` waits for it.
    bool need_notice(int need, Pending then) noexcept;
    void run_pending() noexcept;
    void load_supporters() noexcept;
    void load_device() noexcept;
    void save_resume(const GuestView &v) noexcept;
    void clear_resume() noexcept;
    // resume.txt: a game to go back to (host restarted, or this app was closed): kept 5 minutes,
    // with the way it was played over (core/resume.hpp).
    using Resume = play::resume::Record;
    Resume resume_;
    bool load_resume() noexcept;
    // room_host.cpp: the host's My room / Remote Play / This PS5 tabs
    bool owner_here(const CompanionDoc &d) const noexcept;
    void host_action_denied(const CompanionDoc &d) noexcept;
    void open_confirm_remove(const CompanionDoc::Guest &g) noexcept;
    void open_confirm_remove(const CompanionDoc::Viewer &v) noexcept;
    void open_confirm_close(const CompanionDoc &d) noexcept;
    // room_host.cpp: "Host a room" (host_start.hpp). Rows: who can join, friends who play, people
    // who can watch, the password, the PS5 user Remote Play signs in (when there is a choice),
    // then Start.
    enum HsRow : int
    {
        hs_who,
        hs_players,
        hs_viewers,
        hs_pw,
        hs_user,
        hs_go,
    };
    int hs_rows(const CompanionDoc &d, int *out) const noexcept;
    void open_host_start() noexcept;
    void input_host_start(std::uint32_t p) noexcept;
    void draw_host_start(ui::Canvas &c) noexcept;
    void send_host_start() noexcept;
    void host_start_frame(const CompanionView &v) noexcept; // a start's end: back to My room
    // "Choose a user" (assign_list.hpp): opened from a waiting player's row with ✕.
    void open_assign(long long guest) noexcept;
    void input_assign(std::uint32_t p) noexcept;
    void draw_assign(ui::Canvas &c) noexcept;
    void assign_frame(const CompanionView &v) noexcept; // the users read again while it shows
    long long assign_guest_ = 0;      // the player it is for (by id)
    std::uint32_t assign_user_ = 0;   // the row under the cursor, by user id (0: Move to viewers)
    bool assign_picked_ = false;      // the cursor was placed (preselected) on this visit
    std::uint64_t assign_read_us_ = 0; // when the users were last asked for
    // The PS5 users signed in here (this app's and the other controllers'): who plays on the couch.
    int couch_users(const char **out, int cap) noexcept;
    host_start::Plan hs_;
    int hs_sel_ = 0;
    bool hs_note_ = false;  // the viewers reminder is up on this visit (it stays until they leave)
    bool hs_auto_ = false;  // from Home's Host: the wizard opens by itself once the room is known closed
    char hs_names_[4][48] = {};
    // room_overlay.cpp: the in-game Room menu, chat lines over the game, voice
    void overlay_frame(std::uint64_t now) noexcept;
    void input_overlay(std::uint32_t p) noexcept;
    int draw_overlay(ui::Canvas &l, const GuestView &v, std::uint64_t now) noexcept; // rows used from the top
    int draw_chat_lines(ui::Canvas &l, const GuestView &v, std::uint64_t now) noexcept; // rows used at the bottom
    void voice_tick(const GuestView &v) noexcept;
    const char *quick_text(int id) const noexcept;

    // Drawing
    void draw_frame(ui::Canvas &c, const char *title) noexcept;
    void draw_hints(ui::Canvas &c, const int *glyphs, const ui::S *labels, int n, int y = 990) noexcept;
    // reserve: room kept beside the value for something drawn after (a player's ping bars).
    void draw_row(ui::Canvas &c, int x, int y, int w, int h, bool sel, const char *title, const char *sub,
                  const char *value = nullptr, int reserve = 0) noexcept;
    void draw_home(ui::Canvas &c) noexcept;
    void draw_pick(ui::Canvas &c) noexcept;
    void draw_way(ui::Canvas &c) noexcept;
    void draw_code(ui::Canvas &c) noexcept;
    void draw_address(ui::Canvas &c) noexcept;
    void draw_joining(ui::Canvas &c, const GuestView &v) noexcept;
    void draw_playing_ui(ui::Canvas &c, const GuestView &v) noexcept;
    int draw_playing_layer(ui::Canvas &c, const GuestView &v, std::uint64_t now, int *top) noexcept;
    void draw_host(ui::Canvas &c, const CompanionView &v) noexcept;
    void draw_settings(ui::Canvas &c) noexcept;
    void draw_hubs(ui::Canvas &c) noexcept;
    const char *guest_message(const GuestView &v, char *buf, std::size_t cap) const noexcept;

    GuestView guest_view() noexcept;
    CompanionView host_view() noexcept;

    // Host screen rows (built from the status each frame)
    struct Row
    {
        enum Kind : std::uint8_t
        {
            pair,
            ask,
            seat_ask, // a viewer asking for a seat (by their id): ✕ a seat, □ not now
            open,
            new_code,
            close,
            guest,
            sw_block,
            sw_max,
            sw_seat,
            sw_invites,
            sw_awake,
            rp_enable,
            rp_pin,
            // Play Rooms
            room_vis,
            room_pw,
            room_ap_friends,
            room_ap_password,
            room_chat,
            room_voice,
            room_start_muted,
            room_lock,
            room_blocked,
            room_mute_all,
            room_name,
            room_ready, // "Ready check" (everyone in gets "Ready?" for 30 s)
            host_start, // "Host a room": Remote Play and the room from here (13.0.10)
            // viewers (13.0.8): one row per viewer (by id), how many may watch, pause / resume all
            viewer,
            room_viewers,
            room_pause_all,
            room_take_all, // "Take back all controllers" (Quick Play, 13.1.12; asks first)
            tab_hint, // a line saying the room is closed / easier in PS5Upload
            chat_open, // "Chat": the room's chat as its host (13.1.12; chat_panel.cpp)
            // the host's own room voice on the TV (13.1.13): My mic, How I talk, each person
            // (by speaker id: volume and mute for this TV)
            hv_mic,
            hv_how,
            hv_person,
        } kind;
        long long id;
        int player;
    };
    int host_rows(const CompanionView &v, Row *rows, int cap) const noexcept;

    const char *version_;
    ui::Image bg_, logo_;
    Settings settings_;
    // The hubs this app knows and the one in use (#1166; hubs.json, hub.txt taken in once).
    hubs::List hubs_;
    char hub_new_name_[48] = {}; // Add a hub: the name typed, while its address is typed
    // An invite for a room on a hub not in the list, while the person is asked (wiped after).
    invite::Invite hub_inv_;
    void load_hubs() noexcept;
    void save_hubs() noexcept;
    // Uses hub i for Rooms, room codes, the phone code and this app's own internet way, now.
    void use_hub(int i) noexcept;
    void apply_hub() noexcept;
    Guest *guest_ = nullptr;
    Companion *host_ = nullptr;
    Screen screen_ = Screen::home;
    Screen stack_[8];
    // The row the cursor was on (kept_) on each screen in stack_, to come back to it (back()).
    stay::Kept stack_kept_[8];
    int depth_ = 0;
    int sel_ = 0;
    // The row the cursor is on in a list the network changes under it (home, the computers, the
    // Join list), by what the row is: a new or a gone row never moves the cursor onto another one.
    stay::Kept kept_;
    std::uint64_t kept_lost_us_ = 0; // when its row went and another slid under the cursor (stay::too_soon)
    bool for_host_ = false; // the pick screen chooses the host's computer
    // Play Rooms state
    RoomsNet *rooms_net_ = nullptr;
    RoomsNet::View rv_;
    std::uint32_t rv_rev_ = 0;
    rooms::Sort sort_ = rooms::Sort::best;
    rooms::Filter filter_;
    rooms::Tab rooms_tab_ = rooms::Tab::pub; // the Join list's tab (L2/R2), kept in the settings
    char focus_key_[72] = {};
    std::uint64_t focus_since_ = 0;
    textkb::Keyboard kb_;
    Kb kb_for_ = Kb::password;
    char kb_title_[200] = {};
    std::uint64_t kb_typed_us_ = 0;
    Pending pending_ = Pending::none;
    rooms::Card pending_card_;
    rooms::Card join_card_; // the card being joined (for Try again and the password)
    bool join_from_card_ = false;
    // Watching (13.0.8): what waits with pending_card_ / goes with join_card_, and the Join
    // list's choice on the card under the cursor (← Join, → Watch), kept only for that card.
    bool pending_watch_ = false, join_watch_ = false;
    bool code_watch_ = false; // the enter-code screen's "Watch only" (△)
    // A room by its code (docs/ROOM_CODES.md). The code screen opened from the Join list has no
    // computer picked (`code_hub_`): its Join asks the hub for the room (RoomsNet::find, `finding_`
    // the ask's number while it is out) and knocks on it with the code; not found, the computers
    // on this network as before (the pick screen right over the code screen joins with the code).
    bool code_hub_ = false;
    std::uint32_t finding_ = 0;
    char code_room_[24] = {};     // the room the code found ...
    char code_for_room_[8] = {};  // ... and the code: join_card seals it into the knock
    // A room code, or a Play Room's link, handed over from the phone with its password
    // (join_invite): used once, by choose_card for that room (handed_pw_room_: the code's room once
    // found, or the link's lobby); cleared when the person types a code themselves.
    char handed_pw_[68] = {};
    char handed_pw_room_[24] = {};
    void start_find() noexcept;
    // "The game is full", with the room's size when known (audit D9).
    void seat_full_text(char *out, std::size_t cap) noexcept;
    void found_code() noexcept;
    // The pick screen (or the address keypad over it) was opened for a code the hub didn't know.
    bool code_waits_for_computer() const noexcept;
    bool pick_watch_ = false;
    char pick_key_[72] = {};
    // The Join list's row (and its Watch pick) when the Filter sheet opened: the cursor goes back
    // there, not to the first card on whatever that card offers (back_from_filter).
    stay::Kept filter_from_;
    bool filter_from_watch_ = false;
    // The Join list's row when it was left (○ to Home): opening it again goes back there once the
    // list has come (join_restore), never to whatever room is first by then.
    stay::Kept join_left_;
    bool join_restoring_ = false;
    // The Join list's bar: which of its two buttons ↑ from the list comes back to.
    int join_bar_ = 0;
    struct Confirm
    {
        enum Act : std::uint8_t
        {
            close_room,
            remove,
            make_public,
            remove_pw,
            forget_all,  // Settings: every remembered computer, pairing and friend pass
            forget_host, // the pick screen's triangle: one remembered computer
            unblock,     // the blocked list: let someone ask again
            host_public, // "Host a room" as Public, the first time: then Start
            take_all,    // "Take back all controllers"
            remove_hub,  // Settings › Rooms hub: a hub the person added (confirm_.hub)
            hub_invite,  // an invite for a room on a hub not in the list: once / save / cancel
        } act = close_room;
        int hub = -1; // remove_hub: the hub's place in the list
        long long guest = 0; // remove: the guest's id (their seat is looked up when ✕ is pressed)
        bool viewer = false; // remove: they watch (named by id; looked up among the viewers)
        char tag[8] = {};    // unblock: the blocked device's tag
        char who[64] = {};   // unblock: the name shown
        char host_addr[64] = {}; // forget_host
        std::uint16_t host_port = 0;
        char title[600] = {};
        bool from_rooms = false;
        bool block_room = false, block_always = false;
        int sel = 0;
    } confirm_;
    int menu_player_ = 0;
    long long menu_guest_ = 0;
    bool menu_blocked_ = false; // the menu lists the blocked people
    bool menu_viewer_ = false;  // the menu is a viewer's (menu_guest_ is their id)
    char menu_tag_[8] = {};     // the blocked row the cursor is on, by its tag ("" = by position)
    int menu_act_ = -1, menu_to_ = 0; // a player's menu: the row the cursor is on, by what it does (-1 = by position)
    int host_tab_ = 0;          // 0 My room, 1 Remote Play, 2 This PS5
    Row::Kind host_sel_kind_ = Row::pair;
    long long host_sel_id_ = -1;
    int welcome_page_ = 0;
    // in game
    bool ov_open_ = false;
    // Controller help (13.1.12): "Your controller here" open (the first join ever on this PS5, or
    // the Room menu's Controller help), and the big "To press PS" card shown for this pick.
    bool pad_help_open_ = false;
    // The sheet is owed (the first join ever, or it gave way to the PS5's picker): it opens when
    // pick::sheet_may_open says (13.1.13), never over the picker.
    bool pad_help_due_ = false;
    // The engine gave this player a free user by itself (`auto_given`): "Playing as …" for a while.
    bool auto_given_seen_ = false;
    std::uint64_t auto_given_at_ = 0;
    bool ps_card_big_ = false;
    bool ps_card_now(const GuestView &v) const noexcept;
    void draw_pad_cards(ui::Canvas &l, const GuestView &v) noexcept;
    int ov_sel_ = 0;
    stay::Cursor ov_cur_; // who (or which row after the people) the cursor is on, kept as the list changes
    // keep: put the cursor back on what it was on first. True: that person is gone.
    bool ov_sync(const rooms::RoomState &rs, bool keep) noexcept;
    static constexpr int kOvReady = -1;     // the Room menu's "I'm ready" row (a ready check)
    static constexpr int kOvSeat = -2;      // a viewer's "Ask for a seat" row (13.0.10)
    std::uint64_t ov_leave_until_ = 0;      // "Leave room" pressed once: ✕ again before this leaves
    std::uint32_t ready_rev_seen_ = 0;      // the last ready check asked
    std::uint32_t seat_rev_seen_ = 0;       // the last answer to an ask for a seat, said
    int ov_seat_key_ = -1;                  // the seat row as last drawn (its countdown redraws)
    bool ready_sent_ = false;               // this PS5 answered it
    bool ready_pending(const rooms::RoomState &rs) const noexcept
    {
        return rs.ready_left_s > 0 && rs.ready_asked && !rs.ready_said && !rs.ready_all && !ready_sent_;
    }
    void say_ready() noexcept;
    bool mic_on_ = false;
    // Watching (13.0.8, core/role.hpp): the last change of role shown, until when its words stay
    // up, and when a viewer's ✕ / OPTIONS opened the Room menu (a second press that was already
    // on its way is not taken as a choice in it).
    std::uint32_t role_rev_seen_ = 0;
    std::uint64_t role_note_until_ = 0;
    std::uint64_t ov_opened_us_ = 0;
    // The words for a role's last change ("" none), and for a viewer whose picture is paused.
    const char *role_note(const GuestView &v, char *buf, std::size_t cap) const noexcept;
    voice::Ptt ptt_;
    bool password_asked_ = false;
    bool rtt_saved_ = false;
    // many controllers on one PS5 (seats_app.cpp)
    seats::Seats seats_;
    Guest *seat_[3] = {};
    int seat_user_[3] = {-1, -1, -1};
    int seat_phase_[3] = {-1, -1, -1};
    alignas(Guest) unsigned char seat_mem_[3][sizeof(Guest)];
    char seat_toast_[160] = {};
    std::uint64_t seat_toast_until_ = 0;
    bool released_ = false; // the first player left; the others from this PS5 play on
    void seats_frame(std::uint64_t now) noexcept;
    int draw_seats_strip(ui::Canvas &c, int y) noexcept;
    void seat_toast(ui::S what, const char *name) noexcept;
    bool notice_sent_ = false;        // {"notice": n} went on this join
    std::uint32_t refused_seen_ = 0;  // the last comms refusal shown
    std::uint64_t ov_note_until_ = 0; // a refusal's words over the game
    bool talk_held_ = false; // TOUCHPAD + R1 (or Create) held, from this frame's chords
    bool talk_turned_on_ = false; // the talk key turned the mic on: off again when it is let go
    chat::Log ov_chat_;
    std::uint32_t ov_chat_rev_ = 0;
    // The mic switch (TOUCHPAD + L1, the Room menu's Mic): on or off, with the reasons it can't.
    // `say`: the new state in words over the game for a moment.
    bool mic_switch(bool on, bool say) noexcept;
    // The host's own room voice on the TV (13.1.13, room_overlay.cpp): the companion's voice link
    // is on (`hv_on_`) on a hosting screen of an open room with voice, from a PS5Upload that takes
    // it; the mic, the talk key (hold TOUCHPAD + R1) and whether it turned the mic on, the room's
    // voice as the engine last said it, and the volumes and mutes for this TV. Works while the app
    // runs: a game started on this PS5 closes the app (docs/PHASE0.md), and its voice with it.
    void host_voice_frame(bool hosting, const CompanionView &hv, std::uint64_t now) noexcept;
    bool host_mic_switch(bool on) noexcept;
    const char *host_mic_line() const noexcept;
    bool hv_on_ = false, hv_mic_ = false, hv_talk_held_ = false, hv_talk_turned_on_ = false;
    bool hv_engine_mic_ = false;
    char hv_from_[8] = {};
    std::uint32_t hv_rev_ = 0, hv_held_ = 0;
    std::uint64_t hv_note_until_ = 0;
    const char *hv_note_ = "";
    const char *hv_why_ = "off"; // voice::why_not for the host's mic now
    voice::Ptt hv_ptt_;
    voice::Mixer hv_mixer_;
    Companion::Talk hv_talk_;
    void say_over_game(const char *words, std::uint64_t us) noexcept;

    // chat_panel.cpp: chat - TOUCHPAD + △ in a game (over the picture; the game gets nothing while
    // it is open), and My room's Chat for the host on the TV. The last lines (scroll through the
    // engine's 50), a row of quick messages, and the keyboard: ✕ types, R2 sends, ○ closes.
    struct ChatPanel
    {
        bool open = false;
        bool host = false; // the host's (sent as the room's host), else this player's
        int zone = 2;      // 0 the lines, 1 quick messages, 2 the keyboard
        int scroll = 0;    // lines up from the newest
        int quick = 0;     // 0-15
        textkb::Keyboard kb;
        std::uint64_t typed_us = 0;
    } cp_;
    void chat_open(bool host) noexcept;
    void chat_close() noexcept;
    void chat_input(std::uint32_t p) noexcept;
    void draw_chat_panel(ui::Canvas &c, bool layer) noexcept;
    const chat::Log &chat_lines() const noexcept;
    chat::Log host_chat_; // the room's chat as the host's engine has it (the companion's doc)
    std::uint32_t host_chat_rev_ = 0;
    // The controls (TOUCHPAD + one button) with their buttons drawn: the cheat sheet that opens
    // the app, Settings › Controls, and the Room menu's Controls. Returns the height used.
    int draw_controls(ui::Canvas &c, int x, int y, int w) noexcept;
    bool help_landing_ = false; // the cheat sheet is the app's first screen: ✕ goes on
    void landing_done() noexcept;
    char device_[32] = {};
    voice::Mixer mixer_;     // each person's volume and mute (this PS5 only)
    std::uint32_t resume_saved_ = 0; // the joined token kept on disk (its first 4 bytes)
    std::uint64_t resume_saved_at_ = 0; // when it was last written (its time is the 5 minutes' start)
    char join_name_[48] = {};
    // the host's computer: its engine id (pairings are kept by it), its own address (not a
    // Tailscale forward on this console), a helper grant for the next hello, this app's id
    char host_id_[72] = {};
    char host_addr_[64] = {};
    std::uint16_t host_port_ = 0;
    char host_grant_[72] = {};
    char app_id_[40] = {};
    // Host from this PS5: the right computer by itself (a helper grant, the engine streaming this
    // PS5, a paired one, the only one that knows it); false: the person picks.
    bool host_auto() noexcept;
    // GET /api/support on a PS5Upload found nearby: its supporter list kept for Thanks (once a run).
    void refresh_support(const char *addr, std::uint16_t port) noexcept;
    std::atomic<bool> support_checked_{false};
    // Where Minion asked this app to open (helper /v1/intent), read once at start.
    void take_intent() noexcept; // the name a join uses ("" = the PS5 user's); "Pick another name" sets it
    // Thanks & Support: names from the bundled list (or the engine's newer one)
    char supporters_[4096] = {};
    const char *names_[160] = {};
    int n_names_ = 0, n_anonymous_ = 0, thanks_page_ = 0;
    char kofi_[96] = {}, thanks_url_[96] = {};
    char addr_[64] = {};
    std::uint16_t port_ = 19113;
    char engine_name_[65] = {};
    char code_[8] = {};
    char typed_[32] = {};
    char note_[512] = {}; // a short line under a screen (e.g. "That doesn't look like an address")
    std::uint64_t note_until_ = 0;
    bool dirty_ = true;
    std::uint64_t last_draw_ = 0, last_tick_ = 0, joined_at_ = 0, ps_note_until_ = 0;
    bool was_front_ = true;
    bool streaming_ = false;
    std::uint32_t last_doc_rev_ = 0;
    int last_phase_ = -1;
    // repeat for held directions
    std::uint32_t rep_bits_ = 0;
    std::uint64_t rep_next_ = 0;
    // discovery (its thread is never waited for: core/worker.hpp)
    Worker disc_;
    pthread_mutex_t disc_lock_;
    // the remembered computers' addresses, for the discovery thread (under disc_lock_; the
    // settings themselves are the main thread's only)
    char disc_hosts_[Settings::kHosts][64] = {};
    int n_disc_hosts_ = 0;
    net::Answer found_[8];
    int n_found_ = 0;
    bool disc_done_once_ = false;
    Fake fake_;

    // ---- easy join (easy.cpp, docs/EASY_JOIN.md) ----
    struct EasyRow
    {
        enum Kind : std::uint8_t
        {
            invite, // a host sent an invite (the waiting room)
            nearby, // a game open on this network
            again,  // a remembered host: "Play again"
            room,   // a friend's room is open (Rooms › Your friends' rooms)
            resume, // back to the game this PS5 was in (the host restarted, or the app closed)
        } kind = nearby;
        rooms::Card card; // room
        char name[65] = {};
        char addr[64] = {};
        std::uint16_t port = 0;
        const Friend *friend_ = nullptr;
    };
    // Where a join goes, as remembered for Play again (not the helper's local forward).
    struct JoinTarget
    {
        char addr[64] = {};
        std::uint16_t port = 0;
        bool tailnet = false;
        char path[80] = {};
        char name[65] = {};
        // the internet invite this join came with (kept with the host for Play again)
        char room[24] = {};
        char fp[100] = {};
        char key[132] = {};
    };
    static constexpr int kEasyRows = 2; // at most, above the home screen's own rows
    // The home screen's own rows under the easy ones. The PS4 build has no Host: PS5Upload streams
    // from a PS5 only, so a PS4 can join rooms but has none of its own to run.
    enum class HomeRow : int { join, host, settings, thanks, exit };
#ifdef PLAY_PS4
    static constexpr HomeRow kHomeRows[] = {HomeRow::join, HomeRow::settings, HomeRow::thanks, HomeRow::exit};
#else
    static constexpr HomeRow kHomeRows[] = {HomeRow::join, HomeRow::host, HomeRow::settings, HomeRow::thanks,
                                            HomeRow::exit};
#endif
    static constexpr int kHomeN = static_cast<int>(sizeof kHomeRows / sizeof kHomeRows[0]);
    void easy_init() noexcept;
    void easy_frame(std::uint64_t now) noexcept;
    int easy_rows(EasyRow *out, int cap) noexcept;
    // What names row i of the home screen (stay::Kept): the game, room or person of a row above
    // the screen's own rows, or which of its own rows it is.
    static void home_key(const EasyRow *easy, int ne, int i, char *out, std::size_t cap) noexcept;
    bool easy_choose(const EasyRow &r) noexcept;
    void draw_easy_qr(ui::Canvas &c) noexcept;
    void draw_easy_row(ui::Canvas &c, int x, int y, int w, int h, bool sel, const EasyRow &r) noexcept;
    void save_friends() noexcept;
    JoinExtras default_extras() const noexcept;
    // Starts the guest. `ways`: the ways a handed join already has (the invite's or the remembered
    // host's address, then the app's own internet way and the bridge last); null: start()'s
    // address. Discovery adds the engine's other addresses either way, unless the join goes only
    // over the internet.
    void start_join_how(const char *code, const JoinExtras &x, const route::Candidate *ways = nullptr,
                        int n_ways = 0) noexcept;
    // This home's PS5Upload for an internet invite (docs/ROUTES.md §6), from discovery.
    bool own_ps5upload(char *addr, std::size_t cap, std::uint16_t *port, char *name = nullptr,
                       std::size_t name_cap = 0) noexcept;
    // An invite: the hub its link names is used only when it is in the list (or the person says
    // so: Confirm::hub_invite); then join_invite_at with that hub ("" the one in use).
    void join_invite(const invite::Invite &inv) noexcept;
    void join_invite_at(const invite::Invite &inv, const char *hub_url) noexcept;
    void join_again(const Friend &f) noexcept;
    Friends friends_;
    WaitingRoom room_;
    JoinExtras last_extras_;
    route::Candidate last_ways_[route::Selector::kMax]; // a handed join's ways, for Try again
    int n_last_ways_ = 0;
    JoinTarget target_;
    // The engine id of the computer being joined, when known (a picked or remembered one): the
    // ways discovery adds are matched by it. "" = not known.
    char join_id_[72] = {};
    // A join asked for while the last one's thread is still stopping (inside a dial): started
    // when that thread has ended (easy_frame), so the screen never waits for it.
    struct JoinWait
    {
        bool on = false;
        char code[8] = {};
        JoinExtras x;
        route::Candidate ways[route::Selector::kMax];
        int n = 0;
        bool handed = false;
        std::uint64_t since = 0;
    } join_wait_;
    bool friend_saved_ = false;
    bool link_saved_ = false;
    invite::Invite invite_;
    bool has_invite_ = false;
    std::uint64_t invite_until_ = 0;
    bool room_paused_ = false; // the phone code ran its time: △ shows it again
    int last_room_state_ = -1;
    bool last_room_expired_ = false;
};
} // namespace play
