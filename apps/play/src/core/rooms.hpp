// PS5Upload Play - Play Rooms, the guest's side of the lists and the room (docs/ROOMS.md, the
// Play Rooms design): the hub's room list (GET /rooms), a friend's room lookup (GET
// /rooms/status), the host engine's preview (GET /api/join/preview, or the hub's relayed copy),
// the room push while playing ({"room": ...}), sorting and filtering the Join list, the expected
// round trip on a card, and the name rules. Pure logic: no sockets, no clock of its own.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <cstdint>

namespace play::rooms
{
// The rooms protocol this app speaks (1 = 12.6.x Play Together, 2 = 13.0 rooms). A host or a
// guest two versions apart still plays (the design's 10.5).
constexpr int kProto = 2;
constexpr int kProtoWindow = 2;

enum class Vis : std::uint8_t
{
    priv,
    friends,
    pub,
};
Vis vis_from(const char *s) noexcept; // "private" / "friends" / "public"
const char *vis_word(Vis v) noexcept;

// Where a card came from: the Join list's four groups, top to bottom.
enum class Group : std::uint8_t
{
    friends, // Your friends' rooms (friend passes, GET /rooms/status)
    shared,  // Shared with you (an invite pushed to this PS5 in the last 30 minutes)
    nearby,  // On this network (discovery's `together`)
    pub,     // Public rooms (the hub's list)
};

// The ping bars (the design's 6.1): 4 Excellent, 3 Good, 2 Playable, 1 Poor, 0 unknown / lost.
// The tier words are route.cpp's ("excellent" ... "down").
int bars_of(const char *tier) noexcept;

struct Card
{
    Group group = Group::pub;
    char room[24] = {};   // the lobby id on the hub ("" for a nearby game or a pushed invite)
    char name[40] = {};   // the room's name
    char host[40] = {};   // the host's display name
    char tag[8] = {};     // the host device's short tag ("4F2A")
    char game_title[72] = {};
    char game_id[12] = {}; // "PPSA01234"
    int proto = 1;
    char ver[16] = {};
    // capabilities the ad lists (the design's 10.5)
    bool cap_ps5app = false, cap_preview = false, cap_chat = false, cap_voice = false, cap_knock = false;
    int in = 0, max = 0; // players in / room size
    // Viewers (13.0.8): the host engine can admit one (the capability "viewers"; never "watch",
    // which 13.0 engines list and admit nobody on), and who watches / how many may (`viewers:
    // [in, max]`; none said = nobody may). Players and viewers never count against each other.
    bool cap_viewers = false;
    int v_in = 0, v_max = 0;
    bool pw = false;
    bool locked = false; // Friends lookup only
    char vis[10] = {};   // "friends" / "public" when the list says
    char lang[8] = {};
    char region[16] = {}; // na-west na-east central-am south-am eu-west eu-east middle-east africa
                          // asia-south asia-east asia-se oceania (PROTOCOL.md "Rooms")
    char pk[100] = {}; // the room's key (sealed knocks)
    int est_ms = -1;   // the hub's estimate
    int age_s = 0;
    // How reachable the host's network is, as its own engine's check found it (the list's `net`,
    // 13.0.8): 'o' open, 'm' moderate, 's' strict; 0 not said.
    char net = 0;
    // The stream's picture format while it runs (`codec`, 13.1.11): "h264" / "hevc"; "" not said.
    char codec[6] = {};
    // A friend's room that also shows in the list as a locked card (GET /rooms/status `lid`): that
    // locked card is hidden here, where the friend's room is shown in full.
    char lid[20] = {};
    // filled in on this PS5
    int measured_ms = -1; // a real round trip from Details (a direct way)
    int history_ms = -1;  // the last games with this host (by tag)
    char addr[64] = {};   // a nearby game's engine
    std::uint16_t port = 0;
    char from[40] = {};   // Shared with you: who sent it
    // The hub this room is on when it isn't the one in use (#1166: a room handed over from a link
    // that names another hub the person keeps or said yes to): its socket address, wss://…. ""
    // for every room the app's own lists show (they come from the hub in use).
    char hub[128] = {};
};

// A private or Friends room as the list shows it to everyone (`"locked": true`, asked for with
// `locked=1`): a lock, the game when the hub knows it, the players and how long it has been open.
// Nothing in it names the host or lets anyone in: it has no room id, so it can never be joined or
// knocked on from any screen. `lid` is the hub's listing id, which only says "this card".
struct Locked
{
    char lid[20] = {};
    char game_title[72] = {};
    char game_id[12] = {};
    int in = 0, max = 0;
    int age_s = 0;
};

// How often the Join list asks the hub again by itself while it is on screen (the hub's own cache
// is 5 s: sooner would only repeat it).
constexpr int kRefreshS = 30;

// The list the hub answers for GET /rooms, one page at a time.
struct List
{
    static constexpr int kMax = 48;
    static constexpr int kMaxLocked = 24;
    Card cards[kMax];
    int n = 0;
    Locked locked[kMaxLocked]; // never joinable: apart from `cards`
    int n_locked = 0;
    int next = -1; // the next page, -1: none
    int proto_min = 0, proto_latest = 0;
    char app_latest[16] = {};
    char country[4] = {};
    char region[16] = {}; // the viewer's, as the hub sees it
    bool off = false;     // the hub has rooms switched off
    // Private tab (`only=locked`): the hub's totals over every locked summary it lists, not just
    // this page (`"private": {"rooms", "players"}`); -1: not said (a hub from before the tabs).
    int priv_rooms = -1, priv_players = -1;
    // The tab this list was asked for (rooms_net sets it): a list of the other tab is not shown.
    bool priv = false;
};
// Appends the page's rooms to `list` (keeps what is there); false on an unreadable answer.
bool parse_list(const char *text, std::size_t len, List &list) noexcept;
// GET /rooms/status: {"<lobby>": {"slots", "game", "pw", "locked", "pk"}}: updates the friends'
// cards whose room is in it; a card not in the answer is not open (removed). Returns how many stay.
// every_s: how often to ask again (the hub says; 300 in its cut-back mode).
int parse_status(const char *text, std::size_t len, Card *cards, int n, int *every_s = nullptr) noexcept;

// Sorts (the design's 7.0). L1/R1 cycle them on the PS5.
enum class Sort : std::uint8_t
{
    best,
    latency,
    game,
    players,
    space,
    newest,
    count_,
};
const char *sort_param(Sort s) noexcept; // the hub's ?sort= word
Sort sort_from(const char *s) noexcept;

// The Join list's two tabs (L2/R2): Public (the rooms people can ask to join, with filters and
// sorts) and Private (the locked cards of private and Friends rooms, a count and nothing to press).
enum class Tab : std::uint8_t
{
    pub,
    priv,
};

// "Close to you": a round trip of about this or less (the hub's same-or-neighbouring region
// estimate is 30 or 70 ms; a real measurement on this PS5 counts first).
constexpr int kCloseMs = 70;

struct Filter
{
    bool space = false;  // Has space
    bool nopw = false;   // No password
    bool myver = true;   // Works with my version (and takes PS5 app guests)
    bool near = false;   // Close to you (about 70 ms or less; `near=1` to the hub)
    bool watch = false;  // Can watch: a free viewer's place (applied here; the hub has no such filter)
    bool open = false;   // Works with my connection: only hosts with an open port (`net=o`)
    char lang[8] = {};   // "" = any
    char game[72] = {};  // a title (or part of it) or a title id; "" = any
    // How many filters are on (differ from a fresh Filter): "Filters on (N)".
    int count() const noexcept
    {
        return space + nopw + !myver + near + watch + open + (lang[0] != 0) + (game[0] != 0);
    }
    bool any() const noexcept
    {
        return count() > 0;
    }
};
// Can this app join it at all (protocol window, PS5 app guests welcome)?
bool compatible(const Card &c) noexcept;
bool passes(const Card &c, const Filter &f) noexcept;
// The Private tab's line: how many private games are running and how many play in them. The
// hub's totals when it said them, else counted from the locked cards this list has.
void private_counts(const List &l, int *rooms, int *players) noexcept;
// The Private tab's line, "<games> · <players>": each count in its one form (no %d) when it is 1,
// else its many form (one %d). Returns the length written (0: did not fit).
std::size_t private_count_line(char *out, std::size_t cap, int rooms, int players, const char *games_one,
                               const char *games, const char *players_one, const char *players_many) noexcept;
// Home's "N public rooms open now" under "Join a room": the rooms of the Join list's first
// page (its default query: list_query(best, Filter{}, 0)) that this app can join. 0 for a list the
// hub has switched off.
int open_count(const List &l) noexcept;
// That line: nothing (0, out "") when no room is open, the one form (no %d) at 1, else the many
// form (one %d). Returns the length written.
std::size_t open_line(char *out, std::size_t cap, int n, const char *one, const char *many) noexcept;
// The rooms server (the hub) as the Join screen's status line says it, from the answers to the
// GETs the list already makes (no asks of its own): checking (no answer yet), online (it answered
// and serves this app; a 429 or a 404 is still an answer), unreachable (no answer, a timeout, a
// 5xx, or a refusal that is not about the app), update (403 {"why":"update_app"} or
// {"why":"unknown_client"}: the hub's client gate turns this release away).
enum class Server : std::uint8_t
{
    checking,
    online,
    unreachable,
    update,
};
// One GET's answer: `status` its HTTP status (< 0: no answer), `body` its body (may be null).
Server server_status(int status, const char *body, std::size_t len) noexcept;
// The status line: "Rooms server: checking…", "Rooms server: online · 42 ms" (`ms` < 0: no
// latency, the online word alone), or the unreachable / update line. Returns the length written.
std::size_t server_line(char *out, std::size_t cap, Server s, int ms, const char *checking, const char *online,
                        const char *online_ms, const char *unreachable, const char *update) noexcept;
// How often home asks the hub for that count again, at most (it asks when home is shown and it is
// due, and while home stays up).
constexpr int kOpenCountS = 60;
// This locked card is the room of a friend already shown in full (its `lid`).
bool friend_has(const Locked &l, const Card *friends, int n) noexcept;
// Public cards only are sorted; the other groups keep their order (friends first, never paged away).
void sort(Card *cards, int n, Sort s) noexcept;
// The hub's query for the Public tab: a sort, a filter and a page (no locked cards).
std::size_t list_query(char *out, std::size_t cap, Sort s, const Filter &f, int page) noexcept;
// The hub's query for the Private tab: only the locked cards (`locked=1&only=locked`), a page.
std::size_t private_query(char *out, std::size_t cap, int page) noexcept;

// The round trip a card shows: measured, else the last games with that host, else the hub's
// estimate; -1 unknown. `measured` says which.
int expected_ms(const Card &c, bool *measured = nullptr) noexcept;
// The bars for a round trip alone (the tier lines 20/40/80 ms).
int bars_for_ms(int ms) noexcept;
bool full(const Card &c) noexcept;

// Watching (13.0.8). The room takes viewers and its engine can admit one: only then is anything
// about viewers shown or sent.
bool takes_viewers(const Card &c) noexcept;
// ...and a place to watch is free.
bool watch_free(const Card &c) noexcept;
// What ✕ can do on a card: ask for a seat, ask to watch, or neither.
enum class Door : std::uint8_t
{
    none,
    join,
    watch,
};
struct Doors
{
    bool join = false;  // a seat may be asked for (the room has space and this app can join it)
    bool watch = false; // "Watch" is offered (the room takes viewers and has a place)
    Door first = Door::none; // what ✕ does unless the person picks the other: a seat while one
                             // is free, watching when the seats are full
};
Doors doors(const Card &c) noexcept;
// The door for what the person picked: watching when they asked for it and it is offered.
Door door_for(const Doors &d, bool picked_watch) noexcept;

// How this PS5 gets to a card's room, for the badge on the card and the Join list's "Internet:"
// chip. A game on this network is reached straight, and a room on the hub (public, a friend's)
// over the internet by the app itself (its own WebRTC channel, docs/ROUTES.md): both "Works from
// here". PS5Upload on this home network is only the fallback for a network the app's own way can't
// cross, which no badge can know beforehand (the join says so when it happens). A pushed invite
// ("Shared with you") can name the host's own addresses: nothing is said until it is tried.
enum class Reach : std::uint8_t
{
    unknown, // no badge
    here,
};
Reach reach_of(const Card &c) noexcept;
// The chip under the list: rooms over the internet are played from here.
inline Reach internet_reach() noexcept
{
    return Reach::here;
}

// The host engine's preview (the design's 6.4), what Details shows.
struct Preview
{
    bool ok = false;
    int proto = 1;
    bool cap_chat = false, cap_voice = false, cap_ready = false, cap_group = false;
    // Viewers (13.0.8): the engine's capability and `room.viewers: [in, max]` (-1: not said, an
    // engine from before viewers).
    bool cap_viewers = false;
    int v_in = 0, v_max = -1;
    char host[40] = {}, tag[8] = {}, ver[16] = {};
    int playing_min = -1;
    char room_name[40] = {}, vis[10] = {}, approval[12] = {}, chat[8] = {}, lang[8] = {}, region[16] = {};
    int size = 0, watchers = 0, asking = 0;
    bool pw = false;
    char game_id[12] = {}, game_title[72] = {}, game_players[12] = {};
    char res[12] = {}, codec[8] = {};
    int fps = 0, kbps = 0;
    bool hdr = false;
    int link_rtt = -1;
    char link_tier[12] = {};
    struct Player
    {
        char name[40] = {};
        int seat = 0;
        char kind[8] = {}; // host, ps5, web, app
        char tier[12] = {};
        int rtt_ms = -1;
    } players[4];
    int n_players = 0;
};
bool parse_preview(const char *text, std::size_t len, Preview &p) noexcept;
// What a card says about viewers once its host's preview is read (the preview is the engine's own
// word: an invite, a code or a game nearby has no card that says).
void viewers_from_preview(Card &c, const Preview &p) noexcept;

// The room as the host engine pushes it to each player in game (`{"room": {...}}`, 10.2), and
// the voice and mute messages beside it.
struct RoomState
{
    bool known = false;
    char name[40] = {};
    int size = 0;
    struct Player
    {
        int id = -1;          // the voice speaker id (the engine's), -1 not said
        char name[40] = {};
        std::uint32_t color = 0; // 0xRRGGBB, 0 not said
        int seat = 0;
        bool you = false;
        bool speaking = false;
        bool muted = false;   // host-muted voice (🔇 beside the name)
    } players[8];
    int n_players = 0;
    // Who watches (13.0.8; never in `players`), and how many may (-1: the engine does not say).
    struct Viewer
    {
        long long id = 0;
        char name[40] = {};
        bool you = false, paused = false;
    } viewers[16]; // up to 16 watch (13.1.12; 4 before)
    int n_viewers = 0;
    int viewers_max = -1;
    int you_rtt = -1, link_rtt = -1;
    char you_tier[12] = {}, link_tier[12] = {};
    char chat[8] = {};     // "off" / "quick" / "text" ("" = the host has no chat)
    char voice[8] = {};    // "off" / "ptt" / "open" ("" = the host has no voice)
    bool muted_voice = false, muted_chat = false;
    char paused[8] = {};   // voice paused: "poor" (the connection needs it for the game)
    // The engine's chat and voice (API.md "Play Rooms chat and voice"): {"comms"} and {"voice"}.
    bool comms_known = false;
    int notice_ver = 0;     // the notice version the engine wants accepted
    bool accepted = false;  // this person's acceptance reached the engine
    bool cap_chat = false, cap_voice = false;
    int you_sid = -1;
    bool mic_on = false, ptt = false, stepped = false;
    int kbps = 24, frame_ms = 20;
    struct Person
    {
        int sid = -1;
        char name[40] = {};
        int player = 0;
        bool host = false, muted = false, paused = false, mic = false, speaking = false;
    } people[8];
    int n_people = 0;
    // The host's ready check (design 7.5): seconds left (-1 none), everyone ready, this player
    // asked and said ready; ready_rev bumps on each new {"ready": {"left_s"}} ask.
    int ready_left_s = -1;
    bool ready_all = false, ready_asked = false, ready_said = false;
    std::uint32_t ready_rev = 0;
    // the last refusal ({"comms_refused": {what, why, notice?, retry_ms?}}); rev bumps on each
    char refused_what[8] = {}, refused_why[16] = {};
    int retry_ms = 0;
    std::uint32_t refused_rev = 0;
};
// Reads any of {"room"}, {"comms"}, {"voice"}, {"muted"}, {"comms_refused"}, {"ready"} into `st`
// (the parts a message does not carry stay); false when the message is none of them.
bool parse_room_push(const char *text, std::size_t len, RoomState &st) noexcept;

// Names (the design's 3.5): 1-24 characters of letters, digits, spaces and basic punctuation;
// no links, '@', control or zero-width characters. The text is trimmed and spaces collapsed into
// out; false when nothing usable is left.
bool clean_name(const char *in, char *out, std::size_t cap) noexcept;
// A password typed for a room: 4-64 characters (anything printable).
bool password_ok(const char *pw) noexcept;

// The friend's room lookup query: ?r=a,b,c (at most 16 ids).
std::size_t status_query(char *out, std::size_t cap, const char *const *lobbies, int n) noexcept;

// ---- a room by its code (docs/ROOM_CODES.md) --------------------------------------------------
// GET /rooms/find?k=<the code's fingerprint, invite::code_key>. 0: not a fingerprint.
std::size_t find_query(char *out, std::size_t cap, const char *ck) noexcept;
enum class Find : std::uint8_t
{
    found,  // the room: knock on it with the code
    none,   // no open room has the code (404 {"why":"no_room"}), or a hub from before codes (its 404)
    slow,   // 429 {"why":"rate_limited","retry_s":N}: too many wrong codes, wait
    failed, // no answer, a 5xx, or an answer that can't be read: the hub can't say
};
// The hub's answer (`status` the HTTP status, -1 none) into a card to knock on: the room id, its
// key, the password flag, the places, the protocol, the capabilities; shown as a friend's room
// (Group::friends: it was not picked from the public list). `retry_s`: a 429's wait (else 0).
Find parse_find(int status, const char *text, std::size_t len, Card &c, int *retry_s) noexcept;
} // namespace play::rooms
