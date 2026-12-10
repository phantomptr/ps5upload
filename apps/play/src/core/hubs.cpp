// PS5Upload Play - the hubs this app knows (hubs.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "hubs.hpp"

#include "json.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace play::hubs
{
namespace
{
bool host_char(char c) noexcept
{
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
}

bool starts(const char *s, const char *p) noexcept
{
    const std::size_t n = std::strlen(p);
    for (std::size_t i = 0; i < n; ++i)
    {
        char c = s[i];
        if (c >= 'A' && c <= 'Z')
            c = static_cast<char>(c - 'A' + 'a');
        if (c != p[i])
            return false;
    }
    return true;
}

// Two hosts as links name them: letters in any case, ":443" the same as none.
bool same_host(const char *a, const char *b) noexcept
{
    auto len = [](const char *h) {
        std::size_t n = std::strlen(h);
        if (n > 4 && !std::strcmp(h + n - 4, ":443"))
            n -= 4;
        return n;
    };
    const std::size_t na = len(a), nb = len(b);
    if (na != nb)
        return false;
    for (std::size_t i = 0; i < na; ++i)
    {
        char x = a[i], y = b[i];
        if (x >= 'A' && x <= 'Z')
            x = static_cast<char>(x - 'A' + 'a');
        if (y >= 'A' && y <= 'Z')
            y = static_cast<char>(y - 'A' + 'a');
        if (x != y)
            return false;
    }
    return true;
}

// The name as kept: no control characters, spaces trimmed, at most kNameMax characters.
void clean_name(const char *in, char *out, std::size_t cap) noexcept
{
    std::size_t n = 0;
    int chars = 0;
    while (*in == ' ')
        ++in;
    for (const unsigned char *p = reinterpret_cast<const unsigned char *>(in); *p && n + 1 < cap;)
    {
        if (*p < 0x20 || *p == 0x7f)
        {
            ++p;
            continue;
        }
        // one UTF-8 character (its lead byte and continuation bytes) at a time
        std::size_t len = *p < 0x80 ? 1 : *p >= 0xf0 ? 4 : *p >= 0xe0 ? 3 : *p >= 0xc0 ? 2 : 1;
        if (chars >= List::kNameMax || n + len >= cap)
            break;
        std::size_t k = 0;
        for (; k < len && p[k]; ++k)
            out[n++] = static_cast<char>(p[k]);
        p += k; // a character cut short by the end of the text: never step past its NUL
        ++chars;
    }
    while (n && out[n - 1] == ' ')
        --n;
    out[n] = 0;
}
} // namespace

bool host_ok(const char *host) noexcept
{
    if (!host || !*host)
        return false;
    std::size_t n = 0;
    while (host[n] && host[n] != ':')
    {
        if (!host_char(host[n]))
            return false;
        ++n;
    }
    if (!n || n > 63 || host[0] == '.' || host[0] == '-' || host[n - 1] == '.')
        return false;
    if (!host[n])
        return true;
    const char *p = host + n + 1;
    if (!*p || std::strlen(p) > 5)
        return false;
    for (const char *q = p; *q; ++q)
        if (*q < '0' || *q > '9')
            return false;
    const long port = std::strtol(p, nullptr, 10);
    return port >= 1 && port <= 65535 && n + 1 + std::strlen(p) <= 63;
}

bool normalize(const char *typed, char *out, std::size_t cap, bool plain) noexcept
{
    if (!typed || !out || !cap)
        return false;
    out[0] = 0;
    while (*typed == ' ' || *typed == '\t')
        ++typed;
    const char *s = typed;
    bool tls = true;
    if (starts(s, "https://"))
        s += 8;
    else if (starts(s, "wss://"))
        s += 6;
    else if (starts(s, "http://") || starts(s, "ws://"))
    {
        if (!plain)
            return false;
        tls = false;
        s += s[1] == 's' || s[1] == 'S' ? 5 : 7;
    }
    else if (std::strstr(s, "://"))
        return false;
    char host[72];
    std::size_t n = 0;
    while (s[n] && s[n] != '/' && s[n] != ' ' && s[n] != '?' && s[n] != '#')
    {
        if (n + 1 >= sizeof host)
            return false;
        host[n] = s[n];
        ++n;
    }
    host[n] = 0;
    for (std::size_t i = 0; i < n; ++i)
        if (host[i] >= 'A' && host[i] <= 'Z')
            host[i] = static_cast<char>(host[i] - 'A' + 'a');
    if (!host_ok(host))
        return false;
    // the path: "" or "/" is the hub's own /ws; another is kept (letters, digits, - _ . /)
    char path[48] = "/ws";
    const char *p = s + n;
    std::size_t pl = 0;
    while (p[pl] && p[pl] != ' ' && p[pl] != '?' && p[pl] != '#')
        ++pl;
    while (pl > 1 && p[pl - 1] == '/')
        --pl;
    if (pl > 1)
    {
        if (pl >= sizeof path)
            return false;
        for (std::size_t i = 0; i < pl; ++i)
        {
            const char c = p[i];
            if (!(host_char(c) || c == '_' || c == '/'))
                return false;
            path[i] = c;
        }
        path[pl] = 0;
    }
    // nothing after the address but spaces
    for (const char *q = p + pl; *q; ++q)
        if (*q != ' ' && *q != '/' && *q != '\r' && *q != '\n')
            return false;
    const int w = std::snprintf(out, cap, "%s://%s%s", tls ? "wss" : "ws", host, path);
    if (w <= 0 || static_cast<std::size_t>(w) >= cap)
    {
        out[0] = 0;
        return false;
    }
    return true;
}

bool host_of(const char *url, char *out, std::size_t cap) noexcept
{
    if (!url || !cap)
        return false;
    const char *s = !std::strncmp(url, "wss://", 6) ? url + 6 : !std::strncmp(url, "ws://", 5) ? url + 5 : nullptr;
    if (!s)
        return false;
    std::size_t n = 0;
    while (s[n] && s[n] != '/')
        ++n;
    if (!n || n >= cap)
        return false;
    std::memcpy(out, s, n);
    out[n] = 0;
    return true;
}

void shown_address(const char *url, char *out, std::size_t cap) noexcept
{
    char host[72];
    if (!host_of(url, host, sizeof host))
    {
        std::snprintf(out, cap, "%s", url);
        return;
    }
    std::snprintf(out, cap, "%s://%s", !std::strncmp(url, "wss://", 6) ? "https" : "http", host);
}

bool official_host(const char *host) noexcept
{
    if (!host)
        return false;
    for (const char *o : kOfficialHosts)
        if (same_host(host, o))
            return true;
    return false;
}

bool official_url(const char *url) noexcept
{
    char u[128], h[72];
    if (!url || !normalize(url, u, sizeof u) || !host_of(u, h, sizeof h) || !official_host(h))
        return false;
    const char *path = std::strchr(u + 6, '/');
    return path && !std::strcmp(path, "/ws");
}

List::List() noexcept
{
    std::snprintf(hubs_[0].url, sizeof hubs_[0].url, "%s", kOfficialUrl);
}

const char *List::name(int i) const noexcept
{
    if (i <= 0 || i >= n_)
        return kOfficialName;
    return hubs_[i].name[0] ? hubs_[i].name : hubs_[i].url;
}

bool List::select(int i) noexcept
{
    if (i < 0 || i >= n_)
        return false;
    sel_ = i;
    return true;
}

int List::find_host(const char *host) const noexcept
{
    if (!host || !*host)
        return -1;
    if (official_host(host))
        return 0;
    char h[72];
    for (int i = 0; i < n_; ++i)
    {
        if (!host_of(hubs_[i].url, h, sizeof h))
            continue;
        if (same_host(h, host))
            return i;
    }
    return -1;
}

int List::find_url(const char *url) const noexcept
{
    char u[128];
    if (!normalize(url, u, sizeof u, true))
        return -1;
    if (official_url(u))
        return 0;
    for (int i = 0; i < n_; ++i)
        if (!std::strcmp(hubs_[i].url, u))
            return i;
    return -1;
}

List::Add List::add(const char *name, const char *address, int *index, bool plain) noexcept
{
    char u[128];
    if (!normalize(address, u, sizeof u, plain))
        return Add::bad;
    if (official_url(u))
    {
        // the official hub under another of its names: it is first already
        if (index)
            *index = 0;
        return Add::exists;
    }
    for (int i = 0; i < n_; ++i)
        if (!std::strcmp(hubs_[i].url, u))
        {
            if (index)
                *index = i;
            return Add::exists;
        }
    if (n_ >= kMax)
        return Add::full;
    Hub &h = hubs_[n_];
    h = Hub{};
    std::snprintf(h.url, sizeof h.url, "%s", u);
    clean_name(name ? name : "", h.name, sizeof h.name);
    if (!h.name[0])
        host_of(u, h.name, sizeof h.name);
    if (index)
        *index = n_;
    ++n_;
    return Add::added;
}

bool List::remove(int i) noexcept
{
    if (i <= 0 || i >= n_)
        return false;
    for (int k = i + 1; k < n_; ++k)
        hubs_[k - 1] = hubs_[k];
    hubs_[--n_] = Hub{};
    if (sel_ == i)
        sel_ = 0;
    else if (sel_ > i)
        --sel_;
    return true;
}

bool List::parse(const char *text, std::size_t len) noexcept
{
    json::Token toks[96];
    json::Doc d(toks, 96);
    if (!text || !d.parse(text, len) || d.type(0) != json::Type::object)
        return false;
    List l;
    const int arr = d.get(0, "hubs");
    if (d.type(arr) == json::Type::array)
        for (std::uint32_t i = 0; i < d.count(arr); ++i)
        {
            const int o = d.item(arr, i);
            char name[160] = {}, url[200] = {};
            if (d.type(o) != json::Type::object || !d.str(d.get(o, "url"), url, sizeof url))
                continue;
            d.str(d.get(o, "name"), name, sizeof name);
            // the official hub is already first; plain addresses only as hub.txt brought them
            l.add(name, url, nullptr, !std::strncmp(url, "ws://", 5));
        }
    char sel[200] = {};
    if (d.str(d.get(0, "selected"), sel, sizeof sel))
    {
        const int at = l.find_url(sel);
        l.sel_ = at < 0 ? 0 : at;
    }
    char txt[200] = {};
    if (d.str(d.get(0, "hub_txt"), txt, sizeof txt))
        normalize(txt, l.txt_, sizeof l.txt_, true);
    *this = l;
    return true;
}

std::size_t List::write(char *out, std::size_t cap) const noexcept
{
    json::Writer w(out, cap);
    w.open_obj().key("v").num(1LL).key("selected").str(hubs_[sel_].url).key("hubs").raw("[");
    for (int i = 1; i < n_; ++i)
    {
        if (i > 1)
            w.raw(",");
        w.open_obj().key("name").str(hubs_[i].name).key("url").str(hubs_[i].url).close_obj();
    }
    w.raw("]");
    if (txt_[0])
        w.key("hub_txt").str(txt_);
    w.close_obj().raw("\n");
    if (!w.ok())
    {
        if (cap)
            out[0] = 0;
        return 0;
    }
    return w.len();
}

bool List::take_hub_txt(const char *text, std::size_t len) noexcept
{
    char line[160] = {};
    std::size_t n = 0;
    while (n < len && n + 1 < sizeof line && text[n] && text[n] != '\n' && text[n] != '\r')
    {
        line[n] = text[n];
        ++n;
    }
    line[n] = 0;
    char u[128];
    if (!normalize(line, u, sizeof u, true) || !std::strcmp(u, txt_))
        return false;
    int at = -1;
    const Add a = add("", u, &at, true);
    if (a == Add::bad || a == Add::full || at < 0)
        return false;
    std::snprintf(txt_, sizeof txt_, "%s", u);
    sel_ = at;
    return true;
}
} // namespace play::hubs
