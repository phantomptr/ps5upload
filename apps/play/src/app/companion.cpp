// PS5Upload Play - the host's side: the app channel to PS5Upload.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "companion.hpp"

#include "../core/chat.hpp"
#include "../core/json.hpp"
#include "../core/voice.hpp"
#include "log.hpp"

#include <cstdio>
#include <cstring>

namespace play
{
namespace
{
// four players, 16 viewers, four asks, the room with its 50 chat lines, 16 users
constexpr std::size_t kTokens = 3600;

void copy(char *dst, std::size_t cap, const char *src) noexcept
{
    std::snprintf(dst, cap, "%s", src ? src : "");
}

void jstr(const json::Doc &d, int i, char *out, std::size_t cap) noexcept
{
    if (!d.str(i, out, cap))
        out[0] = 0;
}

// A name somebody else chose (a person asking, a guest, a blocked device, a room, a game), as it
// is drawn: without the characters the canvas reads as the app's own translated words, and
// without control and direction marks (chat::clean_from, as chat lines' names are).
void jname(const json::Doc &d, int i, char *out, std::size_t cap) noexcept
{
    char raw[320];
    if (!d.str(i, raw, sizeof raw))
        raw[0] = 0;
    chat::clean_from(raw, out, cap);
}
} // namespace

bool parse_companion_doc(const char *text, std::size_t len, CompanionDoc &doc, Companion::ChatLines *chat) noexcept
{
    if (chat)
        chat->present = false;
    static json::Token toks[kTokens]; // one parser at a time: the companion thread's
    json::Doc d(toks, kTokens);
    if (!d.parse(text, len))
        return false;
    const int root = d.get(0, "doc");
    if (root < 0)
        return false;
    const std::uint32_t rev = doc.rev;
    doc = CompanionDoc{};
    doc.rev = rev + 1;
    doc.paired = d.boolean(d.get(root, "paired"));
    doc.address_hidden = !doc.paired && d.boolean(d.get(root, "address_hidden"));
    const int eng = d.get(root, "engine");
    if (d.type(eng) == json::Type::object)
    {
        jstr(d, d.get(eng, "name"), doc.engine_name, sizeof doc.engine_name);
        jstr(d, d.get(eng, "version"), doc.engine_version, sizeof doc.engine_version);
    }
    else
        jstr(d, d.get(root, "version"), doc.engine_version, sizeof doc.engine_version);
    const int con = d.get(root, "console");
    jstr(d, d.get(con, "name"), doc.console_name, sizeof doc.console_name);
    jstr(d, d.get(con, "addr"), doc.console_addr, sizeof doc.console_addr);
    const int ses = d.get(root, "session");
    doc.playing = d.str_is(d.get(ses, "state"), "playing");
    jstr(d, d.get(ses, "codec"), doc.codec, sizeof doc.codec);
    doc.bitrate_kbps = static_cast<int>(d.integer(d.get(ses, "bitrate_kbps")));
    const int tog = d.get(root, "together");
    doc.together_open = d.boolean(d.get(tog, "open"));
    doc.together_playing = d.boolean(d.get(tog, "playing"));
    doc.max_guests = static_cast<int>(d.integer(d.get(tog, "max_guests"), 3));
    const int inv = d.get(tog, "invite");
    if (d.type(inv) == json::Type::object)
    {
        doc.has_invite = true;
        jstr(d, d.get(inv, "code"), doc.code, sizeof doc.code);
        jstr(d, d.get(inv, "code_display"), doc.code_display, sizeof doc.code_display);
        jstr(d, d.get(inv, "url"), doc.url, sizeof doc.url);
        jstr(d, d.get(inv, "works"), doc.works, sizeof doc.works);
        doc.invite_left_s = static_cast<int>(d.integer(d.get(inv, "expires_in_s")));
    }
    const int pend = d.get(tog, "pending");
    for (std::uint32_t i = 0; i < d.count(pend) && doc.n_asks < 4; ++i)
    {
        const int a = d.item(pend, i);
        auto &x = doc.asks[doc.n_asks++];
        x.id = d.integer(d.get(a, "id"));
        jname(d, d.get(a, "name"), x.name, sizeof x.name);
        jstr(d, d.get(a, "client_kind"), x.client_kind, sizeof x.client_kind);
        jstr(d, d.get(a, "codec_warning"), x.codec_warning, sizeof x.codec_warning);
        // How they found the room: the engine's word is `came` (`via` was the stand-in's).
        jstr(d, d.get(a, "came") >= 0 ? d.get(a, "came") : d.get(a, "via"), x.via, sizeof x.via);
        jstr(d, d.get(a, "tag"), x.tag, sizeof x.tag);
        x.own = d.boolean(d.get(a, "own"));
        x.friend_ok = d.type(d.get(a, "friend")) == json::Type::object;
        jname(d, d.get(a, "like_friend"), x.like_friend, sizeof x.like_friend);
        x.viewer = d.str_is(d.get(a, "role"), "viewer");
        const int pw = d.get(a, "password_ok");
        x.password_ok = d.type(pw) == json::Type::boolean ? (d.boolean(pw) ? 1 : 0) : -1;
        const int rh = d.get(a, "rtt_hint");
        x.rtt_hint = d.type(rh) == json::Type::number ? static_cast<int>(d.integer(rh)) : -1;
        const int gp = d.get(a, "players");
        x.group_size = d.type(gp) == json::Type::array ? static_cast<int>(d.count(gp)) : 0;
    }
    const int gs = d.get(tog, "guests");
    for (std::uint32_t i = 0; i < d.count(gs) && doc.n_guests < 4; ++i)
    {
        const int g = d.item(gs, i);
        auto &x = doc.guests[doc.n_guests++];
        x.id = d.integer(d.get(g, "id"));
        x.player = static_cast<int>(d.integer(d.get(g, "player")));
        jname(d, d.get(g, "name"), x.name, sizeof x.name);
        jstr(d, d.get(g, "state"), x.state, sizeof x.state);
        const int r = d.get(g, "rtt_ms");
        x.rtt_ms = d.type(r) == json::Type::number ? static_cast<int>(d.integer(r)) : -1;
        jstr(d, d.get(g, "via"), x.via, sizeof x.via);
        jstr(d, d.get(g, "came"), x.came, sizeof x.came);
        jstr(d, d.get(g, "client_kind"), x.client_kind, sizeof x.client_kind);
        jstr(d, d.get(g, "route"), x.route, sizeof x.route);
        jstr(d, d.get(g, "tier"), x.tier, sizeof x.tier);
        jstr(d, d.get(g, "tag"), x.tag, sizeof x.tag);
        x.from_rooms = d.boolean(d.get(g, "from_rooms"));
        const int mu = d.get(g, "muted");
        if (d.type(mu) == json::Type::object)
        {
            x.muted_voice = d.boolean(d.get(mu, "voice"));
            x.muted_chat = d.boolean(d.get(mu, "chat"));
        }
        else
            x.muted_voice = d.boolean(mu);
        x.group = d.integer(d.get(g, "group"));
        // whether they may be moved to watching; a PS5Upload that does not say: as before (true)
        x.can_watch = d.boolean(d.get(g, "can_watch"), true);
        // the PS5 user the host gave them (13.1.11)
        const int u = d.get(g, "user");
        if (d.type(u) == json::Type::object)
        {
            x.user = static_cast<std::uint32_t>(d.integer(d.get(u, "id")));
            jname(d, d.get(u, "name"), x.user_name, sizeof x.user_name);
        }
        x.wait_profile = d.boolean(d.get(g, "wait_profile"));
        x.seating = x.wait_profile && d.str_is(d.get(g, "wait_why"), "not_seated");
        x.user_gone = d.boolean(d.get(g, "user_gone"));
        x.stream_seat = d.boolean(d.get(g, "stream_seat"));
        const int lu = d.get(g, "last_user");
        if (d.type(lu) == json::Type::object)
            x.last_user = static_cast<std::uint32_t>(d.integer(d.get(lu, "id")));
        // Quick Play (13.1.12): where they are in choosing who they are on the PS5's picker
        jstr(d, d.get(g, "pick"), x.pick, sizeof x.pick);
        const int qp = d.get(g, "queue_pos");
        x.queue_pos = d.type(qp) == json::Type::number ? static_cast<int>(d.integer(qp)) : 0;
        const int pu = d.get(g, "picked_user");
        if (d.type(pu) == json::Type::object)
        {
            x.picked_id = static_cast<std::uint32_t>(d.integer(d.get(pu, "id")));
            jname(d, d.get(pu, "name"), x.picked_name, sizeof x.picked_name);
            x.picked_quick = !x.picked_name[0];
        }
        x.leftover = d.boolean(d.get(g, "leftover"));
        const int hp = d.get(g, "host_picks");
        x.host_picks = d.type(hp) == json::Type::number ? static_cast<int>(d.integer(hp)) : 0;
    }
    const int hf = d.get(tog, "host_fix");
    if (d.type(hf) == json::Type::object)
    {
        doc.host_fix = true;
        jname(d, d.get(hf, "user"), doc.host_fix_user, sizeof doc.host_fix_user);
    }
    doc.users_full = d.boolean(d.get(tog, "users_full"));
    // The PS5's users (13.1.11): the key is there (null before they were read) where PS5Upload
    // takes the assign intent.
    const int pu = d.get(tog, "ps5_users");
    doc.assign_known = pu >= 0;
    if (d.type(pu) == json::Type::object)
    {
        doc.n_users = 0;
        const int ul = d.get(pu, "users");
        for (std::uint32_t i = 0; d.type(ul) == json::Type::array && i < d.count(ul) && doc.n_users < 16; ++i)
        {
            const int u = d.item(ul, i);
            auto &x = doc.users[doc.n_users];
            x.id = static_cast<std::uint32_t>(d.integer(d.get(u, "id")));
            jname(d, d.get(u, "name"), x.name, sizeof x.name);
            x.signed_in = d.boolean(d.get(u, "signed_in"));
            x.foreground = d.boolean(d.get(u, "foreground"));
            if (x.id)
                ++doc.n_users;
        }
        const int hu = d.get(pu, "host");
        if (d.type(hu) == json::Type::object)
            doc.host_user = static_cast<std::uint32_t>(d.integer(d.get(hu, "id")));
    }
    // Viewers (13.0.8): their own list, and how many may watch. Neither key: a PS5Upload from
    // before viewers.
    const int vmax = d.get(tog, "viewers_max");
    if (d.type(vmax) == json::Type::number)
        doc.viewers_max = static_cast<int>(d.integer(vmax));
    const int vs = d.get(tog, "viewers");
    for (std::uint32_t i = 0; d.type(vs) == json::Type::array && i < d.count(vs) && doc.n_viewers < 16; ++i)
    {
        const int g = d.item(vs, i);
        if (d.type(g) != json::Type::object)
            continue;
        auto &x = doc.viewers[doc.n_viewers++];
        x.id = d.integer(d.get(g, "id"));
        jname(d, d.get(g, "name"), x.name, sizeof x.name);
        jstr(d, d.get(g, "state"), x.state, sizeof x.state);
        const int r = d.get(g, "rtt_ms");
        x.rtt_ms = d.type(r) == json::Type::number ? static_cast<int>(d.integer(r)) : -1;
        jstr(d, d.get(g, "route"), x.route, sizeof x.route);
        jstr(d, d.get(g, "tier"), x.tier, sizeof x.tier);
        jstr(d, d.get(g, "tag"), x.tag, sizeof x.tag);
        x.from_rooms = d.boolean(d.get(g, "from_rooms"));
        const int mu = d.get(g, "muted");
        if (d.type(mu) == json::Type::object)
        {
            x.muted_voice = d.boolean(d.get(mu, "voice"));
            x.muted_chat = d.boolean(d.get(mu, "chat"));
        }
        else
            x.muted_voice = d.boolean(mu);
        x.paused = d.boolean(d.get(g, "paused"));
        jstr(d, d.get(g, "pause"), x.pause, sizeof x.pause);
        x.talk = d.boolean(d.get(g, "talk"));
        x.can_play = d.boolean(d.get(g, "can_play"));
        x.asks_seat = d.boolean(d.get(g, "asks_seat"));
        const int as = d.get(g, "asks_seat_s");
        x.asks_seat_s = x.asks_seat && d.type(as) == json::Type::number ? static_cast<int>(d.integer(as)) : -1;
    }
    if (doc.n_viewers && doc.viewers_max < 0)
        doc.viewers_max = doc.n_viewers;
    // The room (GET /api/join `room`): in the doc beside "together", or inside it.
    int rm = d.get(root, "room");
    if (d.type(rm) != json::Type::object)
        rm = d.get(tog, "room");
    if (d.type(rm) == json::Type::object)
    {
        auto &r = doc.room;
        r.known = true;
        jname(d, d.get(rm, "name"), r.name, sizeof r.name);
        jstr(d, d.get(rm, "visibility"), r.vis, sizeof r.vis);
        r.size = static_cast<int>(d.integer(d.get(rm, "size")));
        r.password = d.boolean(d.get(rm, "password"));
        const int ap = d.get(rm, "approval");
        r.approve_friends = d.boolean(d.get(ap, "friends"), true);
        r.approve_password = d.boolean(d.get(ap, "password"));
        r.locked = d.boolean(d.get(rm, "lock")) || d.boolean(d.get(rm, "locked"));
        jstr(d, d.get(rm, "chat"), r.chat, sizeof r.chat);
        jstr(d, d.get(rm, "voice"), r.voice, sizeof r.voice);
        r.start_muted = d.boolean(d.get(rm, "start_muted"));
        const int li = d.get(rm, "listed");
        jstr(d, d.get(li, "state"), r.listed, sizeof r.listed);
        jstr(d, d.get(li, "why"), r.listed_why, sizeof r.listed_why);
        jstr(d, d.get(rm, "lang"), r.lang, sizeof r.lang);
        jstr(d, d.get(rm, "region"), r.region, sizeof r.region);
        r.nearby = d.boolean(d.get(rm, "nearby"), true);
        const int gm = d.get(rm, "game");
        if (d.type(gm) == json::Type::object)
            jname(d, d.get(gm, "title"), r.game, sizeof r.game);
        else
            jname(d, gm, r.game, sizeof r.game);
        const int hl = d.get(rm, "host_link");
        const int lr = d.get(hl, "rtt_ms");
        r.link_rtt = d.type(lr) == json::Type::number ? static_cast<int>(d.integer(lr)) : -1;
        jstr(d, d.get(hl, "tier"), r.link_tier, sizeof r.link_tier);
        const int bl = d.get(rm, "blocked");
        for (std::uint32_t i = 0; i < d.count(bl) && r.n_blocked < 8; ++i)
        {
            const int b = d.item(bl, i);
            jname(d, d.get(b, "name"), r.blocked[r.n_blocked].name, sizeof r.blocked[0].name);
            jstr(d, d.get(b, "tag"), r.blocked[r.n_blocked].tag, sizeof r.blocked[0].tag);
            ++r.n_blocked;
        }
        // The ready check (or null): {left_s, asked: [ids], ready: [ids], all}; each guest's ✓.
        const int rd = d.get(rm, "ready");
        if (d.type(rd) == json::Type::object)
        {
            r.ready_left_s = static_cast<int>(d.integer(d.get(rd, "left_s")));
            r.ready_asked = static_cast<int>(d.count(d.get(rd, "asked")));
            r.ready_all = d.boolean(d.get(rd, "all"));
            const int ids = d.get(rd, "ready");
            r.ready_n = static_cast<int>(d.count(ids));
            for (std::uint32_t i = 0; i < d.count(ids); ++i)
                for (int k = 0; k < doc.n_guests; ++k)
                    if (doc.guests[k].id == d.integer(d.item(ids, i)))
                        doc.guests[k].ready = true;
        }
        // The room's chat (the host's own view: a PS5Upload that sends it, 13.1.12)
        const int cl = d.get(rm, "chat_log");
        r.chat_log = d.type(cl) == json::Type::array;
        if (chat && r.chat_log)
        {
            chat->present = true;
            chat->n = 0;
            for (std::uint32_t i = 0; i < d.count(cl) && chat->n < chat::Log::kLines; ++i)
            {
                const int c = d.item(cl, i);
                chat::Incoming &in = chat->line[chat->n];
                in = chat::Incoming{};
                jname(d, d.get(c, "from"), in.from, sizeof in.from);
                in.id = d.integer(d.get(c, "id"), -1);
                in.sid = static_cast<int>(d.integer(d.get(c, "sid"), -1));
                in.x = static_cast<int>(d.integer(d.get(c, "x"), 1));
                const int q = d.get(c, "quick");
                if (d.type(q) == json::Type::number)
                    in.quick = d.integer(q) >= 1 && d.integer(q) <= chat::kQuick ? static_cast<int>(d.integer(q)) : 0;
                else
                {
                    char raw[4 * chat::kTextMax + 64];
                    if (d.str(d.get(c, "text"), raw, sizeof raw))
                        chat::clean_text(raw, in.text, sizeof in.text, false);
                }
                if (in.id < 0 || (!in.quick && !in.text[0]))
                    continue;
                chat->host[chat->n] = d.boolean(d.get(c, "host"));
                ++chat->n;
            }
        }
    }
    jstr(d, d.get(ses, "user"), doc.stream_user, sizeof doc.stream_user);
    jstr(d, d.get(con, "owner"), doc.console_owner, sizeof doc.console_owner);
    const int st = d.get(tog, "settings");
    doc.block_system_buttons = d.boolean(d.get(st, "block_system_buttons"), true);
    doc.max_players = static_cast<int>(d.integer(d.get(st, "max_players"), 3));
    doc.stream_seat = d.boolean(d.get(st, "stream_seat"));
    jstr(d, d.get(st, "invites"), doc.invites, sizeof doc.invites);
    doc.settings_rev = d.integer(d.get(st, "rev"));
    static const char *const kRp[] = {"remote_play", "paired"};
    static const char *const kHelper[] = {"helper", "present"};
    doc.rp_paired = d.boolean(d.path(root, kRp, 2));
    const int rp = d.get(root, "remote_play");
    doc.can_host = d.boolean(d.get(rp, "host"));
    doc.host_voice = d.boolean(d.get(rp, "host_voice"));
    const int us = d.get(rp, "users");
    for (std::uint32_t i = 0; i < d.count(us) && doc.n_rp_users < 4; ++i)
    {
        const int u = d.item(us, i);
        auto &x = doc.rp_users[doc.n_rp_users];
        jname(d, d.get(u, "name"), x.name, sizeof x.name);
        x.chosen = d.boolean(d.get(u, "chosen"));
        if (x.name[0])
            ++doc.n_rp_users;
    }
    const int hp = d.path(root, kHelper, 2);
    doc.helper_present = d.type(hp) == json::Type::boolean ? (d.boolean(hp) ? 1 : 0) : -1;
    const int ka = d.get(root, "keep_awake");
    if (d.type(ka) == json::Type::string)
        jstr(d, ka, doc.keep_awake, sizeof doc.keep_awake);
    return true;
}

Companion::Companion(std::uint8_t *msg_buf, std::size_t msg_cap) noexcept : ws_{msg_buf, msg_cap}
{
    pthread_mutex_init(&lock_, nullptr);
}

Companion::~Companion()
{
    stop_and_wait();
    pthread_mutex_destroy(&lock_);
}

bool Companion::start(const char *addr, std::uint16_t port, const char *token, const char *version,
                      TokenFn fn, void *ctx) noexcept
{
    copy(version_, sizeof version_, version);
    pthread_mutex_lock(&lock_);
    copy(next_.addr, sizeof next_.addr, addr);
    next_.port = port;
    copy(next_.token, sizeof next_.token, token);
    copy(next_.version, sizeof next_.version, version);
    next_.token_fn = fn;
    next_.ctx = ctx;
    // A new session: a thread still on the last one sees the number change and ends; nothing it
    // learns after this line reaches the view.
    gen_.fetch_add(1);
    view_ = CompanionView{};
    view_.phase = CompanionView::connecting;
    pthread_mutex_unlock(&lock_);
    work_.want(true);
    if (!work_.pump(entry, this))
    {
        pthread_mutex_lock(&lock_);
        view_.phase = CompanionView::failed;
        copy(view_.why, sizeof view_.why, "unreachable");
        pthread_mutex_unlock(&lock_);
        return false;
    }
    return true;
}

void Companion::stop() noexcept
{
    work_.want(false);
}

void Companion::pump() noexcept
{
    work_.pump(entry, this);
}

void Companion::stop_and_wait() noexcept
{
    work_.stop_and_wait();
}

CompanionView Companion::view() noexcept
{
    pthread_mutex_lock(&lock_);
    CompanionView v = view_;
    pthread_mutex_unlock(&lock_);
    if (v.phase == CompanionView::pairing && v.pair_until_us)
    {
        const std::uint64_t now = net::now_us();
        v.pair_left_s = now < v.pair_until_us ? static_cast<int>((v.pair_until_us - now) / 1000000) : 0;
    }
    return v;
}

void *Companion::entry(void *self) noexcept
{
    auto *c = static_cast<Companion *>(self);
    c->run();
    c->work_.finished(); // the last step: nothing of the owner's is touched after it
    return nullptr;
}

bool Companion::cancelled(void *self) noexcept
{
    return !static_cast<Companion *>(self)->live();
}

void Companion::run() noexcept
{
    pthread_mutex_lock(&lock_);
    cur_ = next_;
    my_gen_ = gen_.load();
    pthread_mutex_unlock(&lock_);
    int fails = 0;
    while (live())
    {
        if (lock_mine() && view_.phase != CompanionView::retrying)
            view_.phase = CompanionView::connecting;
        pthread_mutex_unlock(&lock_);
        int status = 0;
        if (!ws_.open(cur_.addr, cur_.port, "/api/play/app", 4000, &status, cancelled, this))
        {
            if (!live())
                break; // called off (stopped, or another session): nothing to say
            log("companion: connect %s:%u: %s (http %d)", cur_.addr, static_cast<unsigned>(cur_.port), ws_.error(), status);
            if (lock_mine())
            {
                // An engine without the app channel answers the upgrade with 404.
                const bool old = status == 404;
                if (old || ++fails >= 3)
                {
                    view_.phase = CompanionView::failed;
                    copy(view_.why, sizeof view_.why, old ? "old_engine" : status == 429 ? "busy" : "unreachable");
                }
                else
                    view_.phase = CompanionView::retrying;
            }
            pthread_mutex_unlock(&lock_);
            for (int i = 0; i < 20 && live(); ++i)
                net::sleep_ms(100);
            continue;
        }
        fails = 0;
        char hello[400];
        json::Writer w(hello, sizeof hello);
        w.raw("{\"hello\":{");
        if (cur_.token[0])
            w.raw("\"token\":").str(cur_.token).raw(",");
        else if (cur_.grant[0])
            w.raw("\"grant\":").str(cur_.grant).raw(",");
        if (cur_.app_id[0])
            w.raw("\"app_id\":").str(cur_.app_id).raw(",");
        w.raw("\"v\":").str(cur_.version).raw("}}");
        ws_.send_text(hello);
        send_app_state(true, cur_.version);
        open_gen_.store(my_gen_); // the owner's intents go out from here on
        if (voice_want_.load())
            send_voice_link(); // the room's voice again (the mic starts off: the engine's word)
        std::uint64_t last_ping = net::now_us();
        Quiet quiet;
        quiet.start(ws_.bytes_in(), last_ping);
        while (live())
        {
            const auto got = ws_.next(100);
            if (got == net::WsClient::Got::closed)
                break;
            if (got == net::WsClient::Got::message && ws_.op() == ws::kText)
                handle(reinterpret_cast<const char *>(ws_.data()), ws_.size());
            else if (got == net::WsClient::Got::message && ws_.op() == ws::kBinary)
                voice_bundle(ws_.data(), ws_.size());
            const std::uint64_t now = net::now_us();
            if (quiet.gone(ws_.bytes_in(), now, quiet_ms_.load() * 1000ull))
            {
                // The computer went away without a word (off, asleep, unplugged): the same as a
                // socket that closed, so the screen stops showing a room that may be long gone.
                log("companion: nothing from PS5Upload for %u s; coming back", quiet_ms_.load() / 1000);
                ws_.close();
                break;
            }
            if (now - last_ping > 10000000)
            {
                last_ping = now;
                char m[64];
                std::snprintf(m, sizeof m, "{\"ping\":%llu}", static_cast<unsigned long long>(now / 1000));
                ws_.send_text(m);
            }
        }
        open_gen_.store(0); // no intent of a newer session goes down this socket
        if (lock_mine())
        {
            // The socket went: the room's voice state with it (the mic is off on the engine's side).
            talk_ = Talk{};
            talk_rev_.fetch_add(1);
        }
        pthread_mutex_unlock(&lock_);
        if (!live())
        {
            // Stopped (or replaced): PS5Upload hears that the app left from this thread, on its
            // way out; nobody waits for it.
            send_app_state(false, cur_.version);
            net::sleep_ms(30);
            break;
        }
        if (lock_mine())
            view_.phase = CompanionView::retrying;
        pthread_mutex_unlock(&lock_);
        for (int i = 0; i < 20 && live(); ++i)
            net::sleep_ms(100);
    }
    open_gen_.store(0);
    ws_.close();
}

void Companion::handle(const char *t, std::size_t n) noexcept
{
    json::Token toks[48];
    json::Doc d(toks, 48);
    // Small messages first; the doc (large) has its own parser.
    if (n > 3 && std::strncmp(t, "{\"doc\"", 6) == 0)
    {
        CompanionDoc doc;
        pthread_mutex_lock(&lock_);
        doc.rev = view_.doc.rev;
        pthread_mutex_unlock(&lock_);
        if (!parse_companion_doc(t, n, doc, &lines_))
        {
            log("companion: unread doc (%zu bytes): %.*s", n, static_cast<int>(n > 160 ? 160 : n), t);
            return;
        }
        if (lock_mine())
        {
            view_.doc = doc;
            if (lines_.present && merge_chat(lines_, chat_, &chat_last_id_, &chat_primed_, net::now_us()))
                chat_rev_.fetch_add(1);
            if (doc.paired)
                view_.phase = CompanionView::paired;
            else if (view_.phase != CompanionView::pairing)
                view_.phase = CompanionView::unpaired;
        }
        pthread_mutex_unlock(&lock_);
        return;
    }
    // The room's voice, for the host's TV (voice_link): its state, refusals and mutes.
    if (n > 8 && (std::strncmp(t, "{\"voice\"", 8) == 0 || std::strncmp(t, "{\"comms", 7) == 0 ||
                  std::strncmp(t, "{\"muted\"", 8) == 0))
    {
        if (lock_mine())
        {
            if (rooms::parse_room_push(t, n, talk_.st))
            {
                // which of the host's devices has the mic (one host voice at a time)
                json::Token vt[200];
                json::Doc vd(vt, 200);
                const int vv = vd.parse(t, n) ? vd.get(0, "voice") : -1;
                if (vv >= 0 && vd.get(vv, "people") >= 0)
                    jstr(vd, vd.get(vv, "mic_from"), talk_.mic_from, sizeof talk_.mic_from);
                talk_rev_.fetch_add(1);
            }
        }
        pthread_mutex_unlock(&lock_);
        return;
    }
    if (!d.parse(t, n) || d.type(0) != json::Type::object)
        return;
    int v;
    if ((v = d.get(0, "pairing")) >= 0)
    {
        const long long s = d.integer(d.get(v, "expires_in_s"), 300);
        if (lock_mine())
        {
            jstr(d, d.get(v, "code"), view_.pair_code, sizeof view_.pair_code);
            jstr(d, d.get(v, "code_display"), view_.pair_display, sizeof view_.pair_display);
            view_.pair_until_us = net::now_us() + static_cast<std::uint64_t>(s) * 1000000ull;
            view_.phase = CompanionView::pairing;
        }
        pthread_mutex_unlock(&lock_);
        log("companion: pairing code shown (%lld s)", s);
    }
    else if ((v = d.get(0, "paired")) >= 0)
    {
        char tok[80];
        jstr(d, d.get(v, "token"), tok, sizeof tok);
        if (tok[0])
        {
            // kept for the computer this thread talks to, whatever the owner asked for since
            copy(cur_.token, sizeof cur_.token, tok);
            if (cur_.token_fn)
                cur_.token_fn(cur_.addr, cur_.port, tok, cur_.ctx);
            log("companion: paired");
        }
    }
    else if ((v = d.get(0, "auth")) >= 0)
    {
        char auth[16];
        jstr(d, v, auth, sizeof auth);
        if (lock_mine())
        {
            copy(view_.auth, sizeof view_.auth, auth);
            view_.phase = CompanionView::unpaired;
        }
        pthread_mutex_unlock(&lock_);
        log("companion: token not accepted (%s)", auth);
        cur_.token[0] = 0;
        if (cur_.token_fn)
            cur_.token_fn(cur_.addr, cur_.port, "", cur_.ctx);
    }
    else if ((v = d.get(0, "hosting")) >= 0)
    {
        // Hosting from the couch, as it goes (only the start this app asked for last).
        const long long req = d.integer(d.get(v, "req"));
        char stage[12], err[32];
        jstr(d, d.get(v, "stage"), stage, sizeof stage);
        jstr(d, d.get(v, "error"), err, sizeof err);
        if (lock_mine() && view_.hosting.req && req == static_cast<long long>(view_.hosting.req) && stage[0])
        {
            copy(view_.hosting.stage, sizeof view_.hosting.stage, stage);
            copy(view_.hosting.error, sizeof view_.hosting.error, err);
        }
        pthread_mutex_unlock(&lock_);
        log("companion: hosting %s %s", stage, err);
    }
    else if ((v = d.get(0, "done")) >= 0)
    {
        char kind[16];
        jstr(d, v, kind, sizeof kind);
        const bool ok = d.boolean(d.get(0, "ok"), true);
        if (!std::strcmp(kind, "host"))
        {
            const long long req = d.integer(d.get(0, "req"));
            char stage[12], err[32];
            jstr(d, d.get(0, "stage"), stage, sizeof stage);
            jstr(d, d.get(0, "error"), err, sizeof err);
            if (lock_mine() && view_.hosting.req && req == static_cast<long long>(view_.hosting.req) &&
                !std::strcmp(view_.hosting.stage, "asked"))
            {
                copy(view_.hosting.stage, sizeof view_.hosting.stage, ok ? (stage[0] ? stage : "starting") : "failed");
                copy(view_.hosting.error, sizeof view_.hosting.error, ok ? "" : err);
            }
            pthread_mutex_unlock(&lock_);
            log("companion: host %s %s", ok ? "taken" : "refused", ok ? stage : err);
            return; // its words are the host screen's, never the "PS5Upload said no" line
        }
        if (!ok)
        {
            char err[32];
            jstr(d, d.get(0, "error"), err, sizeof err);
            if (lock_mine())
            {
                copy(view_.last_error, sizeof view_.last_error, err);
                view_.last_error_us = net::now_us();
            }
            pthread_mutex_unlock(&lock_);
            log("companion: PS5Upload said no: %s", err);
        }
    }
    else if ((v = d.get(0, "error")) >= 0)
    {
        char err[32];
        jstr(d, v, err, sizeof err);
        if (lock_mine())
        {
            copy(view_.last_error, sizeof view_.last_error, err);
            view_.last_error_us = net::now_us();
        }
        pthread_mutex_unlock(&lock_);
        log("companion: PS5Upload said no: %s", err);
    }
}

bool Companion::intent(const char *body) noexcept
{
    // Only down the socket of the session asked for now: one that is stopping, or still up for
    // the computer before, takes nothing.
    if (!work_.wanted() || open_gen_.load() != gen_.load() || !ws_.is_open())
        return false;
    pthread_mutex_lock(&lock_);
    view_.last_error[0] = 0;
    pthread_mutex_unlock(&lock_);
    return send_intent(body);
}

bool Companion::send_intent(const char *body, std::uint32_t req) noexcept
{
    char m[1600]; // a typed chat line (140 characters, escaped) fits
    const int n = std::snprintf(m, sizeof m, "{%s,\"req\":%u}", body, req ? req : req_.fetch_add(1));
    return n > 0 && static_cast<std::size_t>(n) < sizeof m && ws_.send_text(m);
}

bool Companion::host_start(const char *body, std::size_t len) noexcept
{
    pthread_mutex_lock(&lock_);
    const bool known = view_.doc.can_host;
    pthread_mutex_unlock(&lock_);
    if (!known || !len || len > 400 || !work_.wanted() || open_gen_.load() != gen_.load() || !ws_.is_open())
        return false;
    // The view says "asked", with the req it waits for, before the answer can come.
    const std::uint32_t req = req_.fetch_add(1);
    pthread_mutex_lock(&lock_);
    view_.last_error[0] = 0;
    view_.hosting = CompanionView::Hosting{};
    view_.hosting.req = req;
    copy(view_.hosting.stage, sizeof view_.hosting.stage, "asked");
    pthread_mutex_unlock(&lock_);
    char b[420];
    std::snprintf(b, sizeof b, "%.*s", static_cast<int>(len), body);
    const bool sent = send_intent(b, req);
    if (!sent)
    {
        pthread_mutex_lock(&lock_);
        view_.hosting = CompanionView::Hosting{};
        pthread_mutex_unlock(&lock_);
    }
    return sent;
}

void Companion::host_forget() noexcept
{
    pthread_mutex_lock(&lock_);
    view_.hosting = CompanionView::Hosting{};
    pthread_mutex_unlock(&lock_);
}

void Companion::set_hello(const char *grant, const char *app_id) noexcept
{
    pthread_mutex_lock(&lock_);
    copy(next_.grant, sizeof next_.grant, grant);
    copy(next_.app_id, sizeof next_.app_id, app_id);
    pthread_mutex_unlock(&lock_);
}

bool Companion::pair() noexcept
{
    return intent("\"pair\":{}");
}

bool Companion::decide(long long ask, bool allow) noexcept
{
    char b[96];
    std::snprintf(b, sizeof b, "\"decide\":{\"ask\":%lld,\"allow\":%s}", ask, allow ? "true" : "false");
    return intent(b);
}

bool Companion::kick(int player) noexcept
{
    char b[64];
    std::snprintf(b, sizeof b, "\"kick\":{\"player\":%d}", player);
    return intent(b);
}

bool Companion::invite(bool fresh) noexcept
{
    return intent(fresh ? "\"invite\":{\"new\":true}" : "\"invite\":{}");
}

bool Companion::close_together() noexcept
{
    // only after the app's own confirmation, which names who leaves with the room
    return intent("\"close\":{\"confirm_friends\":true}");
}

bool Companion::set_switch(const char *key, const char *json_value) noexcept
{
    char b[160];
    pthread_mutex_lock(&lock_);
    const long long rev = view_.doc.settings_rev;
    pthread_mutex_unlock(&lock_);
    std::snprintf(b, sizeof b, "\"settings\":{\"rev\":%lld,\"set\":{\"%s\":%s}}", rev, key, json_value);
    return intent(b);
}

bool Companion::room_set(const char *key, const char *json_value) noexcept
{
    char b[400];
    json::Writer w(b, sizeof b);
    w.raw("\"room\":{").str(key).raw(":").raw(json_value).raw("}");
    return w.ok() && intent(b);
}

bool Companion::kick_block(int player, const char *block) noexcept
{
    char b[96];
    if (block && *block)
        std::snprintf(b, sizeof b, "\"kick\":{\"player\":%d,\"block\":\"%s\"}", player, block);
    else
        std::snprintf(b, sizeof b, "\"kick\":{\"player\":%d}", player);
    return intent(b);
}

bool Companion::unblock(const char *tag) noexcept
{
    char b[96];
    json::Writer w(b, sizeof b);
    w.raw("\"unblock\":{\"tag\":").str(tag).raw("}");
    return w.ok() && intent(b);
}

bool Companion::mute(int player, bool voice, bool chat) noexcept
{
    char b[96];
    std::snprintf(b, sizeof b, "\"mute\":{\"player\":%d,\"voice\":%s,\"chat\":%s}", player, voice ? "true" : "false",
                  chat ? "true" : "false");
    return intent(b);
}

bool Companion::mute_all(bool on) noexcept
{
    return intent(on ? "\"mute\":{\"all\":true,\"voice\":true}" : "\"mute\":{\"all\":true,\"voice\":false}");
}

bool Companion::allow_group(long long ask) noexcept
{
    char b[96];
    std::snprintf(b, sizeof b, "\"decide\":{\"ask\":%lld,\"allow\":\"group\"}", ask);
    return intent(b);
}

bool Companion::its_me(long long ask) noexcept
{
    char b[96];
    std::snprintf(b, sizeof b, "\"decide\":{\"ask\":%lld,\"allow\":\"me\"}", ask);
    return intent(b);
}

bool Companion::seat(int player, int to) noexcept
{
    char b[96];
    if (to > 0)
        std::snprintf(b, sizeof b, "\"seat\":{\"player\":%d,\"to\":%d}", player, to);
    else
        std::snprintf(b, sizeof b, "\"seat\":{\"player\":%d,\"to\":\"back\"}", player);
    return intent(b);
}

// ---- viewers (13.0.8) ---------------------------------------------------------------------------
namespace intents
{
namespace
{
std::size_t fit(int n, std::size_t cap) noexcept
{
    return n > 0 && static_cast<std::size_t>(n) < cap ? static_cast<std::size_t>(n) : 0;
}
} // namespace

std::size_t seat_watch(char *out, std::size_t cap, long long guest) noexcept
{
    return fit(std::snprintf(out, cap, "\"seat\":{\"id\":%lld,\"to\":\"watch\"}", guest), cap);
}

std::size_t seat_viewer(char *out, std::size_t cap, long long viewer, int to) noexcept
{
    // never straight to Player 1 (the stream's own controller): 2-4, else the lowest free seat
    if (to >= 2 && to <= 4)
        return fit(std::snprintf(out, cap, "\"seat\":{\"id\":%lld,\"to\":%d}", viewer, to), cap);
    return fit(std::snprintf(out, cap, "\"seat\":{\"id\":%lld,\"to\":\"seat\"}", viewer), cap);
}

std::size_t viewer_pause(char *out, std::size_t cap, long long viewer, bool pause) noexcept
{
    return fit(std::snprintf(out, cap, "\"viewer\":{\"id\":%lld,\"pause\":%s}", viewer, pause ? "true" : "false"), cap);
}

std::size_t viewers_pause_all(char *out, std::size_t cap, bool pause) noexcept
{
    return fit(std::snprintf(out, cap, "\"viewer\":{\"all\":true,\"pause\":%s}", pause ? "true" : "false"), cap);
}

std::size_t viewer_talk(char *out, std::size_t cap, long long viewer, bool talk) noexcept
{
    return fit(std::snprintf(out, cap, "\"viewer\":{\"id\":%lld,\"talk\":%s}", viewer, talk ? "true" : "false"), cap);
}

std::size_t kick_id(char *out, std::size_t cap, long long viewer, const char *block) noexcept
{
    const bool room = block && !std::strcmp(block, "room"), always = block && !std::strcmp(block, "always");
    if (room || always)
        return fit(std::snprintf(out, cap, "\"kick\":{\"id\":%lld,\"block\":\"%s\"}", viewer, always ? "always" : "room"), cap);
    return fit(std::snprintf(out, cap, "\"kick\":{\"id\":%lld}", viewer), cap);
}

std::size_t seat_ask_no(char *out, std::size_t cap, long long viewer) noexcept
{
    return fit(std::snprintf(out, cap, "\"viewer\":{\"id\":%lld,\"seat_ask\":false}", viewer), cap);
}

std::size_t assign(char *out, std::size_t cap, long long guest, std::uint32_t user) noexcept
{
    return fit(std::snprintf(out, cap, "\"assign\":{\"id\":%lld,\"user\":%u}", guest, static_cast<unsigned>(user)), cap);
}

std::size_t by_id(char *out, std::size_t cap, const char *kind, long long guest) noexcept
{
    return fit(std::snprintf(out, cap, "\"%s\":{\"id\":%lld}", kind, guest), cap);
}

std::size_t mute_id(char *out, std::size_t cap, long long viewer, bool voice, bool chat) noexcept
{
    return fit(std::snprintf(out, cap, "\"mute\":{\"id\":%lld,\"voice\":%s,\"chat\":%s}", viewer, voice ? "true" : "false",
                             chat ? "true" : "false"),
               cap);
}
} // namespace intents

// Sent only when this PS5Upload said it has viewers: nothing of these goes to an older one.
bool Companion::viewer_intent(const char *body, std::size_t len) noexcept
{
    pthread_mutex_lock(&lock_);
    const bool known = view_.doc.viewers_max >= 0;
    pthread_mutex_unlock(&lock_);
    return known && len && intent(body);
}

bool Companion::to_watch(long long guest) noexcept
{
    char b[96];
    return viewer_intent(b, intents::seat_watch(b, sizeof b, guest));
}

bool Companion::give_seat(long long viewer, int to) noexcept
{
    char b[96];
    return viewer_intent(b, intents::seat_viewer(b, sizeof b, viewer, to));
}

bool Companion::viewer_pause(long long viewer, bool pause) noexcept
{
    char b[96];
    return viewer_intent(b, intents::viewer_pause(b, sizeof b, viewer, pause));
}

bool Companion::viewers_pause_all(bool pause) noexcept
{
    char b[96];
    return viewer_intent(b, intents::viewers_pause_all(b, sizeof b, pause));
}

bool Companion::viewer_talk(long long viewer, bool talk) noexcept
{
    char b[96];
    return viewer_intent(b, intents::viewer_talk(b, sizeof b, viewer, talk));
}

bool Companion::kick_viewer(long long viewer, const char *block) noexcept
{
    char b[96];
    return viewer_intent(b, intents::kick_id(b, sizeof b, viewer, block));
}

bool Companion::mute_viewer(long long viewer, bool voice, bool chat) noexcept
{
    char b[112];
    return viewer_intent(b, intents::mute_id(b, sizeof b, viewer, voice, chat));
}

bool Companion::seat_ask_no(long long viewer) noexcept
{
    char b[96];
    return viewer_intent(b, intents::seat_ask_no(b, sizeof b, viewer));
}

// Sent only where PS5Upload takes them (the doc's `ps5_users`): an older one is sent nothing.
bool Companion::assign(long long guest, std::uint32_t user) noexcept
{
    pthread_mutex_lock(&lock_);
    const bool known = view_.doc.assign_known;
    pthread_mutex_unlock(&lock_);
    char b[96];
    const std::size_t n = intents::assign(b, sizeof b, guest, user);
    return known && n && user && intent(b);
}

bool Companion::read_users() noexcept
{
    pthread_mutex_lock(&lock_);
    const bool known = view_.doc.assign_known;
    pthread_mutex_unlock(&lock_);
    return known && intent("\"users\":{}");
}

bool Companion::take_back(long long guest) noexcept
{
    char b[64];
    return intents::by_id(b, sizeof b, "take_back", guest) && intent(b);
}

bool Companion::give_back(long long guest) noexcept
{
    char b[64];
    return intents::by_id(b, sizeof b, "give_back", guest) && intent(b);
}

bool Companion::retry_pick(long long guest) noexcept
{
    char b[64];
    return intents::by_id(b, sizeof b, "retry_pick", guest) && intent(b);
}

bool Companion::take_back_all() noexcept
{
    return intent("\"take_back_all\":{}");
}

bool Companion::ready_check() noexcept
{
    return intent("\"ready\":{\"start\":true}");
}

bool Companion::chat_quick(int id, int notice) noexcept
{
    char b[80];
    // `notice`: the rooms notice version accepted on this PS5 (the engine takes the host's line
    // only once it is), 0 when not
    if (notice > 0)
        std::snprintf(b, sizeof b, "\"chat\":{\"quick\":%d,\"notice\":%d}", id, notice);
    else
        std::snprintf(b, sizeof b, "\"chat\":{\"quick\":%d}", id);
    return intent(b);
}

bool Companion::chat_text(const char *text, int notice) noexcept
{
    char clean[4 * chat::kTextMax + 1];
    if (!chat::clean_text(text, clean, sizeof clean, false))
        return false;
    char b[4 * chat::kTextMax * 2 + 96];
    json::Writer w(b, sizeof b);
    w.raw("\"chat\":{\"text\":");
    w.str(clean);
    if (notice > 0)
    {
        char nb[32];
        std::snprintf(nb, sizeof nb, ",\"notice\":%d", notice);
        w.raw(nb);
    }
    w.raw("}");
    return w.ok() && intent(b);
}

void Companion::chat_copy(chat::Log &out) noexcept
{
    pthread_mutex_lock(&lock_);
    out = chat_;
    pthread_mutex_unlock(&lock_);
}

void Companion::chat_read() noexcept
{
    pthread_mutex_lock(&lock_);
    const bool had = chat_.unread() > 0;
    chat_.read_all();
    pthread_mutex_unlock(&lock_);
    if (had)
        chat_rev_.fetch_add(1);
}

bool Companion::merge_chat(const ChatLines &in, chat::Log &log, long long *last_id, bool *primed,
                           std::uint64_t now) noexcept
{
    bool changed = false;
    // a new room: its line ids start again
    if (in.n && in.line[in.n - 1].id < *last_id)
    {
        log.clear();
        *last_id = -1;
        changed = true;
    }
    const bool history = !*primed;
    for (int i = 0; i < in.n; ++i)
    {
        const chat::Incoming &l = in.line[i];
        if (l.id > *last_id)
        {
            // what was there before this TV looked is history: no toasts, not unread
            log.add_line(l, history && now > chat::kFadeUs ? now - chat::kFadeUs : now, in.host[i]);
            *last_id = l.id;
            changed = true;
            continue;
        }
        // the same line again ("×3"): its count
        for (int k = log.size() - 1; k >= 0; --k)
            if (log.at(k).id == l.id)
            {
                if (l.x > log.at(k).times)
                {
                    log.add_line(l, now, in.host[i]);
                    changed = true;
                }
                break;
            }
    }
    if (history)
        log.read_all();
    *primed = true;
    return changed;
}

bool Companion::keep_awake(const char *mode) noexcept
{
    char b[80];
    std::snprintf(b, sizeof b, "\"keep_awake\":{\"mode\":\"%s\"}", mode);
    return intent(b);
}

// ---- the host's room voice on the TV ----
bool Companion::voice_link(bool on, int notice) noexcept
{
    pthread_mutex_lock(&lock_);
    const bool known = view_.doc.host_voice;
    pthread_mutex_unlock(&lock_);
    if (on && !known)
        return false;
    const bool was = voice_want_.exchange(on);
    voice_notice_.store(notice);
    if (!on)
    {
        pthread_mutex_lock(&lock_);
        talk_ = Talk{};
        pthread_mutex_unlock(&lock_);
        talk_rev_.fetch_add(1);
        return was ? intent("\"voice_link\":{\"on\":false}") : true;
    }
    if (!work_.wanted() || open_gen_.load() != gen_.load() || !ws_.is_open())
        return false; // sent when the socket comes up
    return send_voice_link();
}

bool Companion::send_voice_link() noexcept
{
    char b[80];
    const int notice = voice_notice_.load();
    if (notice > 0)
        std::snprintf(b, sizeof b, "\"voice_link\":{\"on\":true,\"notice\":%d}", notice);
    else
        std::snprintf(b, sizeof b, "\"voice_link\":{\"on\":true}");
    return ws_.is_open() && send_intent(b);
}

bool Companion::room_mic(const char *word) noexcept
{
    if (!voice_want_.load() || !work_.wanted() || open_gen_.load() != gen_.load() || !ws_.is_open())
        return false;
    char m[48];
    std::snprintf(m, sizeof m, "{\"room_mic\":\"%s\"}", word);
    return ws_.send_text(m);
}

bool Companion::send_voice(std::uint16_t seq, std::uint8_t level, const std::uint8_t *opus, std::size_t len) noexcept
{
    if (!voice_want_.load() || !work_.wanted() || open_gen_.load() != gen_.load() || !ws_.is_open())
        return false;
    std::uint8_t f[4 + voice::kMaxOpus];
    const std::size_t n = voice::up_frame(f, sizeof f, seq, level, opus, len);
    if (!n || !ws_.send(ws::kBinary, f, n))
        return false;
    pthread_mutex_lock(&lock_);
    ++talk_.frames_out;
    pthread_mutex_unlock(&lock_);
    return true;
}

void Companion::voice_bundle(const std::uint8_t *d, std::size_t n) noexcept
{
    if (!n || d[0] != voice::kDown || !voice_want_.load())
        return;
    voice::Item it[voice::kMaxSpeakers + 1];
    const int k = voice::parse_down(d, n, it, voice::kMaxSpeakers + 1);
    const VoiceFn fn = voice_fn_.load();
    for (int i = 0; i < k; ++i)
        if (fn)
            fn(it[i].speaker, it[i].seq, it[i].opus, it[i].len);
    if (k > 0)
    {
        pthread_mutex_lock(&lock_);
        talk_.frames_in += static_cast<unsigned>(k);
        pthread_mutex_unlock(&lock_);
    }
}

Companion::Talk Companion::talk() noexcept
{
    pthread_mutex_lock(&lock_);
    Talk t = talk_;
    pthread_mutex_unlock(&lock_);
    return t;
}

bool Companion::app_state(bool foreground) noexcept
{
    char b[128];
    std::snprintf(b, sizeof b, "\"app\":{\"open\":true,\"foreground\":%s,\"v\":\"%s\"}",
                  foreground ? "true" : "false", version_);
    return intent(b);
}

// The thread's own (its session's socket, whatever is wanted now).
bool Companion::send_app_state(bool foreground, const char *version) noexcept
{
    char b[128];
    std::snprintf(b, sizeof b, "\"app\":{\"open\":true,\"foreground\":%s,\"v\":\"%s\"}",
                  foreground ? "true" : "false", version);
    return ws_.is_open() && send_intent(b);
}
} // namespace play
