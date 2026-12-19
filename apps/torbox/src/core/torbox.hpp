// PS5Upload TorBox - the TorBox protocol for the console app: the sign-in state, the library,
// and the link for one file. Pure parsing and decisions, no sockets, so the host tests can run
// it against fixed answers. The transport (BearSSL, apps/play's net/tls.cpp) sends the request
// and hands the answer back here.
//
// The key is sent only in an Authorization header to api.torbox.app and is never put in a URL,
// a log line or the screen.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <cstddef>
#include <optional>
#include <string>
#include <vector>

namespace torbox
{

inline constexpr const char *kApiBase = "https://api.torbox.app/v1/api";
inline constexpr const char *kSignInPage = "https://tor.box/link";
inline constexpr const char *kAppName = "ps5upload";
inline constexpr std::size_t kPageSize = 100;

// One answer from TorBox: its HTTP status and body.
struct Answer
{
    int status = 0;
    std::string body;
};

// The sign-in code the user types on TorBox's page.
struct DeviceCode
{
    std::string device_code; // stays on the console; sent back only when polling
    std::string user_code;   // shown on the TV
    std::string verify_url;  // a TorBox page (or the default one)
    int expires_in = 600;    // seconds
    int interval = 5;        // seconds between polls
};

enum class Poll
{
    pending,
    slow_down,
    expired,
    denied,
    approved,
};

struct PollReply
{
    bool ok = false;       // false: `error` says what to show, and the sign-in is not over
    Poll state = Poll::pending;
    std::string key;       // set when approved
    std::string error;
};

// A file of a library item, as the library lists it.
struct File
{
    long long id = 0;
    std::string name; // TorBox's short name, else the last part of its path
    long long size = 0;
};

// One download in the library.
struct Item
{
    long long id = 0;
    std::string name;
    long long size = 0;
    bool finished = false; // only a finished download has links
    std::vector<File> files;
};

// The library kinds TorBox keeps: their list path and the name of the id a link takes.
struct Kind
{
    const char *path;    // "torrents", "webdl" or "usenet"
    const char *id_name; // "torrent_id", "web_id" or "usenet_id"
};

// The kind for a path, or nullptr when there is none.
const Kind *kind_for(const std::string &path);

// The sign-in page to show: TorBox's own page, else the default one.
std::string trusted_verify_url(const std::string &candidate);

// A started sign-in, or nullopt when TorBox gave no code.
std::optional<DeviceCode> parse_device_code(const Answer &answer);

// One poll answer: approved (with the key), still waiting, or a reason to stop.
PollReply parse_poll(const Answer &answer);

// The library page: the items, or false with the sentence to show in `error`.
bool parse_library(const Answer &answer, std::vector<Item> &out, std::string &error);

// A direct link for one file, or false with the sentence to show in `error`.
bool parse_link(const Answer &answer, std::string &url, std::string &error);

// Whether a link is one the console may fetch: http or https, no spaces, control characters or
// fragment.
bool valid_link(const std::string &url);

// A file the console installs from a link: a package, in any letter case.
bool is_package(const std::string &name);

// The sentence for a refused call, the way the desktop engine words it.
std::string failure_message(const Answer &answer);

} // namespace torbox
