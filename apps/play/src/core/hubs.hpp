// PS5Upload Play - the hubs this app knows (#1166): the official one, always first and never
// removed, and any the person added in Settings (a name and an https address). One of them is the
// one in use: Rooms, room codes, the phone code and this app's own way over the internet all go to
// that hub only. Kept in /data/ps5upload-play/hubs.json. An older `hub.txt` (one line, ws:// or
// wss://) is taken into the list once per address it names, and used. Pure code: tested on a
// computer.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <cstdint>

// The official hub's name the app uses by default (one of kOfficialHosts).
#define PLAY_OFFICIAL_HUB_HOST "hub.phantomptr.com"

namespace play::hubs
{
// The official hub's names: one hub answering on each, so a link, invite or hand-off naming any of
// them names the official hub (list index 0), never a hub to ask about. Exact names only.
constexpr const char *kOfficialHosts[] = {"hub.phantomptr.com", "ps5hub.phantomptr.com"};
constexpr const char *kOfficialHost = PLAY_OFFICIAL_HUB_HOST;
constexpr const char *kOfficialUrl = "wss://" PLAY_OFFICIAL_HUB_HOST "/ws";
constexpr const char *kOfficialHttps = "https://" PLAY_OFFICIAL_HUB_HOST;
constexpr const char *kOfficialName = "PS5Upload";

struct Hub
{
    char name[40] = {}; // as the person typed it ("" for the official one: shown as kOfficialName)
    char url[128] = {}; // the hub's socket: wss://host[:port]/path (ws:// only from hub.txt)
};

// A hub's host as links name it (`hub=` in an invite): letters, digits, dots and dashes, an
// optional :port (1-65535); at most 63 characters. False for anything else.
bool host_ok(const char *host) noexcept;

// What the person typed (or hub.txt said) as the hub's socket address, into `out`:
//   "https://play.example.com"        -> "wss://play.example.com/ws"
//   "https://play.example.com:8443/"  -> "wss://play.example.com:8443/ws"
//   "play.example.com"                -> "wss://play.example.com/ws"
//   "wss://hub.example.com/ws"        -> as it is
// A path other than "/" is kept ("https://x.example/hub/ws" -> "wss://x.example/hub/ws").
// `plain` lets http:// and ws:// through (a test hub in hub.txt); typed addresses must be https.
// False when it is not a usable address.
bool normalize(const char *typed, char *out, std::size_t cap, bool plain = false) noexcept;

// One of the official hub's names (any case, ":443" the same as none); false for anything else,
// "hub.phantomptr.com.evil.example" included.
bool official_host(const char *host) noexcept;

// A socket address on one of the official hub's names: wss://<official name>[:443]/ws.
bool official_url(const char *url) noexcept;

// "wss://hub.example/ws" -> "hub.example" (with :port when it has one); false when unreadable.
bool host_of(const char *url, char *out, std::size_t cap) noexcept;

// "https://hub.example" for showing ("http://" for a ws:// test hub), port kept.
void shown_address(const char *url, char *out, std::size_t cap) noexcept;

class List
{
  public:
    static constexpr int kMax = 8;
    static constexpr int kNameMax = 32; // characters, as the keyboard takes them

    List() noexcept;
    int count() const noexcept
    {
        return n_;
    }
    const Hub &at(int i) const noexcept
    {
        return hubs_[i < 0 || i >= n_ ? 0 : i];
    }
    // The name to show: the official hub's own name for index 0 and for an empty name.
    const char *name(int i) const noexcept;
    bool official(int i) const noexcept
    {
        return i == 0;
    }
    int selected() const noexcept
    {
        return sel_;
    }
    const Hub &current() const noexcept
    {
        return hubs_[sel_];
    }
    // Uses this hub for Rooms (false: no such hub).
    bool select(int i) noexcept;
    // The hub whose host (as links name it) is this, or -1.
    int find_host(const char *host) const noexcept;
    // The hub with this socket address (normalised), or -1.
    int find_url(const char *url) const noexcept;
    enum class Add : std::uint8_t
    {
        added,
        exists, // that address is in the list already (*index says where)
        bad,    // not an https address
        full,
    };
    // Adds a hub (typed address, normalised; `plain` as normalize()). *index: where it is.
    Add add(const char *name, const char *address, int *index = nullptr, bool plain = false) noexcept;
    // Removes a hub the person added (never the official one). The hub in use going: the official
    // one is used. False: nothing removed.
    bool remove(int i) noexcept;

    // hubs.json: {"v":1,"selected":"<url>","hubs":[{"name":"…","url":"…"},…],"hub_txt":"<url>"}.
    // The official hub is always first, whatever the file says; bad or repeated entries are
    // dropped. False when the text is not such a file (the list is then as it was).
    bool parse(const char *text, std::size_t len) noexcept;
    std::size_t write(char *out, std::size_t cap) const noexcept;

    // hub.txt's text (one line). A new address there (not the one taken last time) is added if
    // missing and used; the same address again changes nothing, so a choice made in Settings
    // afterwards stays. True when the list changed (save it).
    bool take_hub_txt(const char *text, std::size_t len) noexcept;

  private:
    Hub hubs_[kMax];
    int n_ = 1;
    int sel_ = 0;
    char txt_[128] = {}; // the last hub.txt address taken
};
} // namespace play::hubs
