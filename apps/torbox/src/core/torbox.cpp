// PS5Upload TorBox - see torbox.hpp. The rules and the sentences follow the desktop engine's
// TorBox client (engine/crates/ps5upload-engine/src/torbox_api.rs), so both apps answer the
// same way.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "torbox.hpp"

#include "core/json.hpp"

#include <cctype>
#include <cstring>
#include <vector>

namespace torbox
{
namespace
{

namespace pj = play::json;

// Enough tokens for a full page of the library. Each Token is a few words, so this is the
// largest parse a single answer needs.
constexpr std::uint32_t kTokens = 16384;

std::string lower(std::string s)
{
    for (char &c : s)
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::string trim(const std::string &s)
{
    std::size_t b = 0, e = s.size();
    while (b < e && std::isspace(static_cast<unsigned char>(s[b])))
        ++b;
    while (e > b && std::isspace(static_cast<unsigned char>(s[e - 1])))
        --e;
    return s.substr(b, e - b);
}

// A parsed answer body. The document refers to the body text, so the body must outlive it.
class Parsed
{
  public:
    explicit Parsed(const std::string &body) : tokens_(kTokens), doc_(tokens_.data(), kTokens)
    {
        ok_ = doc_.parse(body.data(), body.size());
    }
    bool ok() const noexcept
    {
        return ok_;
    }
    const pj::Doc &doc() const noexcept
    {
        return doc_;
    }

  private:
    std::vector<pj::Token> tokens_;
    pj::Doc doc_;
    bool ok_ = false;
};

// The text of a string value, or "" when the value is not a string.
std::string text_of(const pj::Doc &d, int i)
{
    if (d.type(i) != pj::Type::string)
        return {};
    std::vector<char> buf(d.at(static_cast<std::uint32_t>(i)).len + 1);
    if (!d.str(i, buf.data(), buf.size()))
        return {};
    return std::string(buf.data());
}

// The root object's member `key` as text, or "" when it is missing or not a string.
std::string root_text(const pj::Doc &d, const char *key)
{
    return text_of(d, d.get(0, key));
}

// The data of a successful answer: its index in the document, or -1.
int data_index(const Parsed &p)
{
    const pj::Doc &d = p.doc();
    if (!p.ok() || !d.boolean(d.get(0, "success"), false))
        return -1;
    return d.get(0, "data");
}

// The key in an approved sign-in's data: a string, or an object with the key in one field.
std::string key_from(const pj::Doc &d, int data)
{
    if (d.type(data) == pj::Type::string)
        return trim(text_of(d, data));
    if (d.type(data) != pj::Type::object)
        return {};
    static const char *const fields[] = {"access_token", "token", "api_key", "apikey", "key"};
    for (const char *f : fields)
    {
        std::string key = trim(text_of(d, d.get(data, f)));
        if (!key.empty())
            return key;
    }
    return {};
}

std::string basename(const std::string &path)
{
    const std::size_t slash = path.rfind('/');
    return slash == std::string::npos ? path : path.substr(slash + 1);
}

} // namespace

const Kind *kind_for(const std::string &path)
{
    static const Kind kinds[] = {
        {"torrents", "torrent_id"},
        {"webdl", "web_id"},
        {"usenet", "usenet_id"},
    };
    for (const Kind &k : kinds)
        if (path == k.path)
            return &k;
    return nullptr;
}

std::string trusted_verify_url(const std::string &candidate)
{
    static const char *const trusted[] = {"https://torbox.app/", "https://www.torbox.app/", "https://tor.box/"};
    for (const char *prefix : trusted)
        if (candidate.compare(0, std::strlen(prefix), prefix) == 0)
            return candidate;
    return kSignInPage;
}

std::optional<DeviceCode> parse_device_code(const Answer &answer)
{
    if (answer.status != 200)
        return std::nullopt;
    Parsed p(answer.body);
    if (!p.ok())
        return std::nullopt;
    const pj::Doc &d = p.doc();
    const int data = data_index(p);
    if (data < 0 || d.type(data) != pj::Type::object)
        return std::nullopt;

    DeviceCode code;
    code.device_code = text_of(d, d.get(data, "device_code"));
    code.user_code = text_of(d, d.get(data, "code"));
    if (code.device_code.empty() || code.user_code.empty())
        return std::nullopt;

    std::string page = text_of(d, d.get(data, "verification_url_complete"));
    if (page.empty())
        page = text_of(d, d.get(data, "verification_url"));
    code.verify_url = trusted_verify_url(page);
    code.expires_in = static_cast<int>(d.integer(d.get(data, "expires_in"), 600));
    code.interval = static_cast<int>(d.integer(d.get(data, "interval"), 5));
    return code;
}

PollReply parse_poll(const Answer &answer)
{
    PollReply r;
    Parsed p(answer.body);
    const pj::Doc &d = p.doc();
    const std::string error = p.ok() ? lower(root_text(d, "error")) : std::string();

    if (answer.status == 200 && error.empty() && data_index(p) >= 0)
    {
        r.key = key_from(d, data_index(p));
        if (r.key.empty())
        {
            r.error = "TorBox approved the sign-in, but its answer holds no key";
            return r;
        }
        r.ok = true;
        r.state = Poll::approved;
        return r;
    }
    if (answer.status == 429)
    {
        r.ok = true;
        r.state = Poll::slow_down;
        return r;
    }
    if (answer.status >= 500)
    {
        r.error = "TorBox is busy: try again";
        return r;
    }
    if (error == "device_code_not_used")
    {
        r.ok = true;
        r.state = Poll::pending;
    }
    else if (error == "access_denied")
    {
        r.ok = true;
        r.state = Poll::denied;
    }
    else if (error == "device_code_used")
    {
        r.error = "this code was already used: start the sign-in again";
    }
    else if (answer.status == 404 || error == "item_not_found")
    {
        r.ok = true;
        r.state = Poll::expired;
    }
    else
    {
        r.error = "TorBox stopped the sign-in: try again";
    }
    return r;
}

bool parse_library(const Answer &answer, std::vector<Item> &out, std::string &error)
{
    out.clear();
    Parsed p(answer.body);
    const int data = answer.status == 200 && p.ok() ? data_index(p) : -1;
    if (data < 0)
    {
        error = failure_message(answer);
        return false;
    }
    const pj::Doc &d = p.doc();
    if (d.type(data) != pj::Type::array)
    {
        error = "TorBox sent a library that is not a list";
        return false;
    }
    for (std::uint32_t i = 0; i < d.count(data); ++i)
    {
        const int v = d.item(data, i);
        if (d.type(d.get(v, "id")) != pj::Type::number)
            continue; // an entry without an id has nothing to link to
        Item it;
        it.id = d.integer(d.get(v, "id"));
        it.name = text_of(d, d.get(v, "name"));
        it.size = d.integer(d.get(v, "size"), 0);
        it.finished = d.boolean(d.get(v, "download_finished"), false);

        const int files = d.get(v, "files");
        for (std::uint32_t j = 0; d.type(files) == pj::Type::array && j < d.count(files); ++j)
        {
            const int f = d.item(files, j);
            if (d.type(d.get(f, "id")) != pj::Type::number)
                continue;
            File file;
            file.id = d.integer(d.get(f, "id"));
            file.name = text_of(d, d.get(f, "short_name"));
            if (file.name.empty())
                file.name = basename(text_of(d, d.get(f, "name")));
            file.size = d.integer(d.get(f, "size"), 0);
            it.files.push_back(file);
        }
        out.push_back(it);
    }
    return true;
}

bool parse_link(const Answer &answer, std::string &url, std::string &error)
{
    Parsed p(answer.body);
    const int data = answer.status == 200 && p.ok() ? data_index(p) : -1;
    if (data < 0)
    {
        error = failure_message(answer);
        return false;
    }
    url = text_of(p.doc(), data);
    if (!valid_link(url))
    {
        error = "TorBox did not give a link for that file.";
        return false;
    }
    return true;
}

bool valid_link(const std::string &url)
{
    if (url.compare(0, 7, "http://") != 0 && url.compare(0, 8, "https://") != 0)
        return false;
    for (unsigned char c : url)
        if (c <= 0x20 || c == 0x7f || c == '#')
            return false;
    return true;
}

bool is_package(const std::string &name)
{
    const std::string n = lower(name);
    return n.size() >= 4 && n.compare(n.size() - 4, 4, ".pkg") == 0;
}

std::string failure_message(const Answer &answer)
{
    if (answer.status == 0)
        return "could not reach TorBox (check the PS5's internet connection)";
    std::string detail;
    Parsed p(answer.body);
    if (p.ok())
    {
        detail = root_text(p.doc(), "detail");
        if (detail.empty())
            detail = root_text(p.doc(), "error");
    }
    switch (answer.status)
    {
    case 401:
    case 403:
        return "TorBox rejected the saved key. Sign in to TorBox again.";
    case 404:
        return "TorBox has no such item.";
    case 429:
        return "TorBox is busy: try again in a minute.";
    default:
        if (detail.empty())
            return "TorBox answered HTTP " + std::to_string(answer.status) + ".";
        return "TorBox answered HTTP " + std::to_string(answer.status) + ": " + detail;
    }
}

} // namespace torbox
