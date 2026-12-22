// PS5Upload Play - the guest: joining a friend's Play Together over the engine's guest socket.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "guest.hpp"

#include "../core/json.hpp"
#include "../core/thread.hpp"
#include "../core/voice.hpp"
#include "../net/seal.hpp"
#include "log.hpp"

#include <cstdio>
#include <cstring>

namespace play
{
namespace
{
constexpr std::uint64_t kResumeWindowUs = 58ull * 1000000; // the engine keeps a seat 60 s
// The host's PS5 restarting its stream (the engine said "waiting"): the engine keeps a seat its
// same 60 s then too (audit D9: coming back for 5 minutes outlived the seat it came back for).
constexpr std::uint64_t kRestartWindowUs = kResumeWindowUs;
constexpr std::uint64_t kPingEveryUs = 2000000;

void copy(char *dst, std::size_t cap, const char *src) noexcept
{
    std::snprintf(dst, cap, "%s", src ? src : "");
}
} // namespace

Guest::Guest(GuestSinks &sinks, std::uint8_t *msg_buf, std::size_t msg_cap) noexcept
    : sinks_{sinks}, ws_{msg_buf, msg_cap}, msg_cap_{msg_cap}
{
    pthread_mutex_init(&lock_, nullptr);
    pthread_mutex_init(&route_lock_, nullptr);
}

bool Guest::start(const char *addr, std::uint16_t port, const char *code, const char *name,
                  const char *version) noexcept
{
    if (running_.load())
        return false;
    // Nowhere to go: no address and no ways (a room with no way from this console). Refused
    // before anything starts, so nothing ever says "PS5Upload at :0".
    pthread_mutex_lock(&route_lock_);
    const int n_ways = n_routes_;
    pthread_mutex_unlock(&route_lock_);
    if ((!addr || !*addr || !port) && n_ways == 0)
        return false;
    join();
    copy(addr_, sizeof addr_, addr);
    port_ = port;
    copy(code_, sizeof code_, code);
    copy(name_, sizeof name_, name);
    copy(version_, sizeof version_, version);
    // Back to a game after this app was closed: the kept token resumes the seat.
    copy(token_, sizeof token_, extras_.resume);
    challenge_[0] = 0;
    copy(room_pk_, sizeof room_pk_, extras_.pk);
    host_restarting_ = false;
    pthread_mutex_lock(&lock_);
    chat_.clear();
    pthread_mutex_unlock(&lock_);
    stop_ = leave_ = nudge_ = false;
    joined_ = raw_pad_ = false;
    released_ = false;
    watching_ = may_talk_ = false;
    have_offset_ = false;
    switch_to_ = -1;
    last_skipped_ = -1;
    lost_tries_ = 0;
    bridge_why_[0] = 0;
    rtc_why_[0] = 0;
    pthread_mutex_lock(&lock_);
    view_ = GuestView{};
    // (no address of its own, only ways across the internet: nothing to name)
    if (addr && *addr && port)
        std::snprintf(view_.engine, sizeof view_.engine, "%s:%u", addr, static_cast<unsigned>(port));
    view_.asked_watch = extras_.viewer && !extras_.no_media && !extras_.group[0] && !extras_.resume[0];
    pthread_mutex_unlock(&lock_);
    running_ = true;
    if (start_thread(&thread_, entry, this) != 0)
    {
        running_ = false;
        return false;
    }
    return true;
}

void Guest::leave() noexcept
{
    leave_ = true;
    stop_ = true;
}

void Guest::join() noexcept
{
    if (thread_)
    {
        pthread_join(thread_, nullptr);
        thread_ = {};
    }
}

GuestView Guest::view() noexcept
{
    pthread_mutex_lock(&lock_);
    GuestView v = view_;
    pthread_mutex_unlock(&lock_);
    return v;
}

void Guest::set_phase(GuestView::Phase p, const char *why) noexcept
{
    pthread_mutex_lock(&lock_);
    if (view_.phase != p)
        view_.phase_since_us = net::now_us();
    view_.phase = p;
    copy(view_.why, sizeof view_.why, why);
    pthread_mutex_unlock(&lock_);
    log("guest: phase %d%s%s", static_cast<int>(p), why && *why ? " why " : "", why ? why : "");
}

// What may go up the socket in this guest's role (core/role.hpp): every sender asks here first.
bool Guest::may(role::Up what) const noexcept
{
    role::State s;
    s.role = watching_.load() ? role::Role::viewer : role::Role::player;
    s.talk = may_talk_.load();
    return role::may_send(s, what);
}

// The role the engine said (joined, the status, a move by the host, a pause): kept for the
// screen, and for the senders at once - the controller stops with the message that says "viewer".
void Guest::take_role(const proto::GuestEvent &e) noexcept
{
    role::Said m;
    m.role = e.role_word;
    m.player = e.player;
    m.has_viewer = e.has_viewer;
    m.paused = e.v_paused;
    m.why = e.v_why;
    m.talk = e.v_talk;
    pthread_mutex_lock(&lock_);
    const std::uint32_t rev = view_.role.rev;
    const bool was_viewer = view_.role.viewer();
    role::apply(view_.role, m);
    const role::State now = view_.role;
    if (now.known)
        view_.player = now.player;
    // a seat given, or moved to watching: the last ask for a seat is over
    if (now.viewer() != was_viewer)
        role::seat_reset(view_.seat);
    else if (now.viewer() && e.has_asked_seat)
        role::seat_status(view_.seat, e.v_asked_seat, net::now_us());
    pthread_mutex_unlock(&lock_);
    watching_ = now.viewer();
    may_talk_ = now.viewer() && now.talk;
    if (now.rev != rev)
        log("guest: role %s (player %d, paused %d %s, note %d)", now.viewer() ? "viewer" : "player", now.player,
            now.paused, now.why, static_cast<int>(now.note));
}

bool Guest::send_pad(const proto::PadState &s) noexcept
{
    if (!joined_.load() || released_.load() || !may(role::Up::pad))
        return false;
    std::uint8_t f[proto::kPadFrameMax];
    const std::size_t n = proto::pad_frame(f, sizeof f, pad_seq_.fetch_add(1), s, raw_pad_.load());
    if (!n || !ws_.send(ws::kBinary, f, n))
        return false;
    pthread_mutex_lock(&lock_);
    ++view_.pads_sent;
    pthread_mutex_unlock(&lock_);
    return true;
}

void *Guest::entry(void *self) noexcept
{
    static_cast<Guest *>(self)->run();
    return nullptr;
}

bool Guest::connect_and_hello(bool resume) noexcept
{
    int status = 0;
    if (!route_open(ws_, -1, &status))
    {
        log("guest: connect %s:%u failed: %s (http %d)", addr_, static_cast<unsigned>(port_), ws_.error(), status);
        return false;
    }
    char hello[768];
    // (a knock over the hub was answered with the token: the hello resumes with it)
    make_hello(hello, sizeof hello, resume || token_[0], -1);
    if (!ws_.send_text(hello))
    {
        ws_.close();
        return false;
    }
    log("guest: hello sent (%s, %s)",
        resume       ? "resume"
        : token_[0]  ? "let in" // a knock the host answered: the hello carries its token
        : code_[0]   ? "code"
                     : "nearby",
        addr_);
    return true;
}

// The hello for a join or a resume, on any way (a change of way sends the same one, with the token).
std::size_t Guest::make_hello(char *out, std::size_t cap, bool resume, int way) noexcept
{
#ifdef PLAY_PS4
    // The PS4 build decodes H.264 only (src/ps4/video.cpp): no HEVC, no HDR.
    const proto::ClientCaps caps{version_, false, false, true, true};
#else
    // main10: HDR pictures are shown, tone-mapped to SDR (display.cpp, core/hdr.cpp).
    const proto::ClientCaps caps{version_, true, true, true, true};
#endif
    // Coming back: the token, and the code too in case the seat is gone but the invite still works.
    proto::HelloExtras x;
    x.invite = extras_.invite;
    // Play again through this home's PS5Upload: the host's engine takes no pass from an internet
    // room, so the last internet invite's key asks there (the pass still goes with it).
    if (!extras_.invite[0] && extras_.bridge_invite[0] && (route_is_bridge(way) || route_is_rtc(way)))
        x.invite = extras_.bridge_invite;
    x.again = extras_.again;
    x.remember = extras_.remember;
    x.inbox_room = extras_.inbox_room;
    x.inbox_hub = extras_.inbox_hub;
    x.device = extras_.device;
    x.knock_via = extras_.via;
    x.rooms = true;
    x.no_media = extras_.no_media;
    x.group = extras_.group;
    x.viewer = extras_.viewer;
    if (extras_.no_media)
        x.remember = false, x.inbox_room = x.inbox_hub = nullptr;
    return proto::hello_ex(out, cap, code_, resume ? token_ : nullptr, name_, caps, x);
}

void Guest::run() noexcept
{
    set_phase(GuestView::connecting, "");
    route_pick();
    bool ever_joined = false;
    bool final_state = false;
    while (!final_state)
    {
        if (stop_.load() && !leave_.load())
            break;
        const bool resume = token_[0] != 0;
        if (leave_.load() && !ws_.is_open())
        {
            set_phase(GuestView::ended, "left");
            break;
        }
        if (!connect_and_hello(resume))
        {
            if (!ever_joined)
            {
                const char *e = ws_.error();
                if (rtc_why_[0] && route_is_rtc(-1))
                {
                    // This app's own way across the internet: on a failure of this network's
                    // side (a strict router, UDP blocked), this home's PS5Upload when there is one.
                    char failed_why[24];
                    std::snprintf(failed_why, sizeof failed_why, "%s", rtc_why_);
                    if (route_rtc_fallback() >= 0)
                    {
                        log("route: the internet from this PS5 failed (%s); trying this home's PS5Upload", failed_why);
                        continue;
                    }
                    if (!std::strcmp(failed_why, "knock_name_taken"))
                    {
                        set_phase(GuestView::name_taken, ""); // view_.suggest is the engine's
                        break;
                    }
                    if (!std::strncmp(failed_why, "knock_", 6))
                    {
                        set_phase(GuestView::refused, failed_why + 6);
                        break;
                    }
                    if (!std::strcmp(failed_why, "password"))
                    {
                        set_phase(GuestView::password, "");
                        break;
                    }
                    char why[24];
                    std::snprintf(why, sizeof why, "rtc_%s", failed_why);
                    set_phase(GuestView::failed, why);
                    break;
                }
                if (bridge_why_[0] && route_is_bridge(-1))
                {
                    // A knock from Rooms that the host answered no (or a wrong password): the
                    // same words as any refusal.
                    if (!std::strcmp(bridge_why_, "knock_name_taken"))
                    {
                        set_phase(GuestView::name_taken, "");
                        break;
                    }
                    if (!std::strncmp(bridge_why_, "knock_", 6))
                    {
                        set_phase(GuestView::refused, bridge_why_ + 6);
                        break;
                    }
                    if (!std::strcmp(bridge_why_, "password"))
                    {
                        set_phase(GuestView::password, "");
                        break;
                    }
                    // Through this home's PS5Upload: its own reason, for a plain message.
                    char why[24];
                    std::snprintf(why, sizeof why, "bridge_%s", bridge_why_);
                    pthread_mutex_lock(&lock_);
                    std::snprintf(view_.bridge_at, sizeof view_.bridge_at, "%s", bridge_at_);
                    pthread_mutex_unlock(&lock_);
                    set_phase(GuestView::failed, why);
                    break;
                }
                set_phase(GuestView::failed, !std::strcmp(e, "busy") ? "busy"
                                             : !std::strcmp(e, "upgrade") ? "old_engine"
                                                                          : "unreachable");
                break;
            }
            route_lost("connect");
            if (net::now_us() - dropped_at_ > (host_restarting_ ? kRestartWindowUs : kResumeWindowUs))
            {
                set_phase(GuestView::ended, "lost");
                break;
            }
            for (int i = 0; i < 10 && !stop_.load() && !nudge_.exchange(false); ++i)
                net::sleep_ms(100);
            continue;
        }
        std::uint64_t last_ping = 0;
        Quiet quiet;
        quiet.start(ws_.bytes_in(), net::now_us());
        for (;;)
        {
            if (leave_.load())
            {
                if (joined_.load())
                    ws_.send_text("{\"leave\":1}");
                net::sleep_ms(50);
                ws_.close();
                // The stream's sinks end here too: the decoder went back, and the menu's sound
                // came back, only when the host ended the room, never on Leave.
                if (joined_.exchange(false))
                    sinks_.end();
                set_phase(GuestView::ended, "left");
                final_state = true;
                break;
            }
            const auto got = ws_.next(100);
            if (got == net::WsClient::Got::message)
            {
                if (ws_.op() == ws::kText)
                    handle_text(reinterpret_cast<const char *>(ws_.data()), ws_.size());
                else
                    handle_binary(ws_.data(), ws_.size());
                const auto p = view().phase;
                if (p == GuestView::refused || p == GuestView::ended || p == GuestView::name_taken)
                {
                    final_state = true;
                    ws_.close();
                    break;
                }
                if (p == GuestView::joined && !ever_joined)
                    ever_joined = true;
            }
            // In the game and not a byte from the host's engine for a long while (it says something
            // every second): the computer went away without a word. The same as a socket that
            // closed: back with the token, on another way when there is one.
            bool dropped = got == net::WsClient::Got::closed;
            if (!dropped && quiet.gone(ws_.bytes_in(), net::now_us(), quiet_ms_.load() * 1000ull) && joined_.load())
            {
                log("guest: nothing from the host for %u s; coming back", quiet_ms_.load() / 1000);
                ws_.close();
                dropped = true;
            }
            if (dropped)
            {
                // A change of way in flight: the engine moved the seat to its socket. Taken over
                // when it is confirmed; else the resume path below (never the end of the game).
                if (route_settle())
                {
                    quiet.start(ws_.bytes_in(), net::now_us());
                    continue;
                }
                break;
            }
            const std::uint64_t now = net::now_us();
            if (joined_.load() && now - last_ping >= kPingEveryUs)
            {
                last_ping = now;
                ping_sent_us_ = now;
                route_sent(static_cast<std::uint32_t>(now / 1000));
                char m[1400];
                std::snprintf(m, sizeof m, "{\"ping\":%llu}", static_cast<unsigned long long>(now / 1000));
                ws_.send_text(m);
                char st[640];
                sinks_.stats(st, sizeof st);
                char rs[320];
                route_stats(rs, sizeof rs);
                std::snprintf(m, sizeof m, "{\"stats\":{%s%s}}", st, rs);
                ws_.send_text(m);
            }
            // (a viewer never asks: the engine sends them the next keyframe by itself)
            if (joined_.load() && may(role::Up::keyframe) && sinks_.wants_keyframe() && key_ask_.take(now))
                ws_.send_text("{\"keyframe\":true}");
            route_tick(now);
        }
        if (final_state)
            break;
        // The socket dropped.
        if (joined_.exchange(false))
        {
            sinks_.end();
            dropped_at_ = net::now_us();
            route_lost("drop");
            set_phase(GuestView::reconnecting, ws_.error());
            continue;
        }
        if (ever_joined)
        {
            // dropped again while coming back: keep trying inside the window
            if (net::now_us() - dropped_at_ > (host_restarting_ ? kRestartWindowUs : kResumeWindowUs))
            {
                set_phase(GuestView::ended, "lost");
                break;
            }
            net::sleep_ms(500);
            continue;
        }
        // Closed before the host answered.
        set_phase(GuestView::failed, "closed");
        break;
    }
    route_stop();
    if (joined_.exchange(false))
        sinks_.end();
    ws_.close();
    running_ = false;
}

namespace
{
// The first key of a JSON object message.
bool first_key(const char *t, std::size_t n, const char *key) noexcept
{
    std::size_t i = 0;
    while (i < n && (t[i] == ' ' || t[i] == '{'))
        ++i;
    const std::size_t kl = std::strlen(key);
    return i + kl + 2 <= n && t[i] == '"' && !std::strncmp(t + i + 1, key, kl) && t[i + 1 + kl] == '"';
}
} // namespace

void Guest::handle_room_text(const char *t, std::size_t n) noexcept
{
    if (first_key(t, n, "chat"))
    {
        chat::Incoming in;
        if (!chat::parse(t, n, in))
            return;
        pthread_mutex_lock(&lock_);
        if (in.error[0])
        {
            copy(view_.chat_note, sizeof view_.chat_note, in.error);
            view_.chat_note_us = net::now_us();
        }
        else
        {
            // our own lines come back too (with the engine's id): keep the one already shown
            const bool mine = in.sid >= 0 && in.sid == view_.room.you_sid;
            if (mine && in.x <= 1)
            {
                bool shown = false;
                for (int i = chat_.size() - 1; i >= 0 && !shown; --i)
                    if (chat_.at(i).mine && chat_.at(i).id < 0)
                    {
                        chat_.at(i).id = in.id;
                        shown = true;
                    }
                // the same words again were counted on the line already there (Log::add)
                for (int i = chat_.size() - 1; i >= 0 && !shown; --i)
                    shown = chat_.at(i).mine && chat_.at(i).quick == in.quick && !std::strcmp(chat_.at(i).text, in.text);
                // the history came after we sent it, and took the line we had shown with it
                if (!shown)
                    chat_.add_line(in, net::now_us(), true);
            }
            else
                chat_.add_line(in, net::now_us(), mine);
            view_.chat_unread = chat_.unread();
            ++view_.chat_rev;
        }
        pthread_mutex_unlock(&lock_);
        return;
    }
    if (first_key(t, n, "chat_history"))
    {
        pthread_mutex_lock(&lock_);
        chat_.clear();
        chat::parse_history(t, n, chat_, net::now_us());
        view_.chat_unread = 0;
        ++view_.chat_rev;
        pthread_mutex_unlock(&lock_);
        return;
    }
    pthread_mutex_lock(&lock_);
    rooms::parse_room_push(t, n, view_.room);
    pthread_mutex_unlock(&lock_);
}

bool Guest::send_notice(int version) noexcept
{
    char m[48];
    std::snprintf(m, sizeof m, "{\"notice\":%d}", version);
    return joined_.load() && ws_.send_text(m);
}

bool Guest::release() noexcept
{
    if (!joined_.load() || !may(role::Up::release) || !ws_.send_text("{\"release\":1}"))
        return false;
    released_ = true;
    return true;
}

bool Guest::send_ready() noexcept
{
    // The host's ready check: this player is ready (one who released has no place to answer for).
    return joined_.load() && !released_.load() && may(role::Up::ready) && ws_.send_text("{\"ready\":true}");
}

bool Guest::ask_seat() noexcept
{
    // Only a viewer asks, and only an engine that named the role takes it (one from before
    // viewers has no such message). The engine answers {"seat_ask": …} (handle_text).
    pthread_mutex_lock(&lock_);
    const bool ok = view_.engine_viewers && view_.role.known && view_.role.viewer();
    pthread_mutex_unlock(&lock_);
    char m[24];
    const std::size_t n = proto::seat_ask(m, sizeof m);
    return ok && n && joined_.load() && watching_.load() && ws_.send_text(m);
}

bool Guest::send_flag(int sid) noexcept
{
    char m[48];
    std::snprintf(m, sizeof m, "{\"flag\":%d}", sid);
    return joined_.load() && ws_.send_text(m);
}

bool Guest::seal_and_send(const char *pw) noexcept
{
    if (!challenge_[0] || !room_pk_[0])
        return false;
    char blob[1024];
    // The gid is the hub's on a lobby knock; on the guest socket there is none.
    if (!seal::seal(room_pk_, challenge_, "", pw, blob, sizeof blob, extras_.room_code))
    {
        log("guest: the knock's secret could not be sealed");
        return false;
    }
    char m[1100];
    json::Writer w(m, sizeof m);
    w.raw("{\"knock\":\"sealed\",\"blob\":").str(blob).raw("}");
    return w.ok() && ws_.send_text(m);
}

bool Guest::send_password(const char *pw) noexcept
{
    copy(extras_.password, sizeof extras_.password, pw);
    if (!seal_and_send(pw))
        return false;
    set_phase(GuestView::asking, "");
    return true;
}

bool Guest::send_quick(int id) noexcept
{
    char m[64];
    if (!joined_.load() || !chat::quick_message(m, sizeof m, id))
        return false;
    pthread_mutex_lock(&lock_);
    const bool ok = chat_rate_.take(net::now_us());
    if (ok)
    {
        chat_.add(name_, id, "", net::now_us(), true);
        ++view_.chat_rev;
    }
    else
    {
        copy(view_.chat_note, sizeof view_.chat_note, "slow");
        view_.chat_note_us = net::now_us();
    }
    pthread_mutex_unlock(&lock_);
    return ok && ws_.send_text(m);
}

bool Guest::send_text(const char *text) noexcept
{
    char clean[4 * chat::kTextMax + 1];
    if (!joined_.load() || !chat::clean_text(text, clean, sizeof clean, false))
        return false;
    char m[4 * chat::kTextMax + 64];
    if (!chat::text_message(m, sizeof m, clean))
        return false;
    pthread_mutex_lock(&lock_);
    const bool ok = chat_rate_.take(net::now_us());
    if (ok)
    {
        chat_.add(name_, 0, clean, net::now_us(), true);
        ++view_.chat_rev;
    }
    else
    {
        copy(view_.chat_note, sizeof view_.chat_note, "slow");
        view_.chat_note_us = net::now_us();
    }
    pthread_mutex_unlock(&lock_);
    return ok && ws_.send_text(m);
}

bool Guest::send_mic(const char *state) noexcept
{
    char m[48];
    // (a viewer's mic only when the host lets them talk)
    return joined_.load() && may(role::Up::mic) && voice::mic_message(m, sizeof m, state) && ws_.send_text(m);
}

bool Guest::send_voice(std::uint16_t seq, std::uint8_t level, const std::uint8_t *opus, std::size_t len) noexcept
{
    std::uint8_t f[4 + voice::kMaxOpus];
    const std::size_t n = voice::up_frame(f, sizeof f, seq, level, opus, len);
    if (!joined_.load() || !may(role::Up::voice) || !n || !ws_.send(ws::kBinary, f, n))
        return false;
    pthread_mutex_lock(&lock_);
    ++view_.voice_out;
    pthread_mutex_unlock(&lock_);
    return true;
}

void Guest::chat_copy(chat::Log &out) noexcept
{
    pthread_mutex_lock(&lock_);
    out = chat_;
    pthread_mutex_unlock(&lock_);
}

void Guest::chat_read() noexcept
{
    pthread_mutex_lock(&lock_);
    chat_.read_all();
    view_.chat_unread = 0;
    pthread_mutex_unlock(&lock_);
}

void Guest::handle_text(const char *t, std::size_t n) noexcept
{
    route_heard();
    proto::GuestEvent e;
    if (first_key(t, n, "room") || first_key(t, n, "chat") || first_key(t, n, "voice") || first_key(t, n, "muted") ||
        first_key(t, n, "comms") || first_key(t, n, "comms_refused") || first_key(t, n, "chat_history") ||
        first_key(t, n, "ready"))
    {
        handle_room_text(t, n);
        // The engine's status every second carries the room beside it, in one message
        // ({"room": …, "status": …}, its keys in order): the status is read from it too.
        if (!first_key(t, n, "room") || !proto::parse_guest(t, n, e) || e.type != proto::GuestEvent::status)
            return;
    }
    else if (!proto::parse_guest(t, n, e))
    {
        log("guest: unread message (%zu bytes): %.*s", n, static_cast<int>(n > 160 ? 160 : n), t);
        return;
    }
    switch (e.type)
    {
    case proto::GuestEvent::asking:
        set_phase(GuestView::asking, "");
        break;
    case proto::GuestEvent::waiting:
        host_restarting_ = true;
        set_phase(GuestView::waiting, e.why);
        break;
    case proto::GuestEvent::knock:
        // A knock from Rooms / Friends / Nearby (docs/ROOMS.md): the engine's challenge for a
        // secret, waiting for the host, let in (joined follows), or no.
        if (!std::strcmp(e.knock_state, "challenge"))
        {
            copy(challenge_, sizeof challenge_, e.challenge);
            if (e.pk[0])
                copy(room_pk_, sizeof room_pk_, e.pk);
            if (extras_.password[0])
            {
                if (!seal_and_send(extras_.password))
                    set_phase(GuestView::refused, "password");
            }
            else
                set_phase(GuestView::password, "");
        }
        else if (!std::strcmp(e.knock_state, "wait"))
            set_phase(GuestView::asking, "");
        else if (!std::strcmp(e.knock_state, "no"))
        {
            pthread_mutex_lock(&lock_);
            view_.tries_left = e.tries_left;
            pthread_mutex_unlock(&lock_);
            set_phase(GuestView::refused, e.why[0] ? e.why : "denied");
        }
        break;
    case proto::GuestEvent::name_taken:
        pthread_mutex_lock(&lock_);
        copy(view_.suggest, sizeof view_.suggest, e.suggest);
        pthread_mutex_unlock(&lock_);
        set_phase(GuestView::name_taken, "");
        break;
    case proto::GuestEvent::joined:
    {
        copy(token_, sizeof token_, e.token);
        // An engine that read our caps says so with codec_warning in "joined" (13.0.0 on);
        // older ones read pad buttons as the apps' bits.
        raw_pad_ = e.caps_known;
        pthread_mutex_lock(&lock_);
        view_.player = e.player;
        view_.hevc = e.hevc;
        copy(view_.codec_warning, sizeof view_.codec_warning, e.codec_warning);
        if (e.friend_pass[0])
            copy(view_.friend_pass, sizeof view_.friend_pass, e.friend_pass);
        if (e.lobby[0])
            copy(view_.lobby, sizeof view_.lobby, e.lobby);
        copy(view_.token, sizeof view_.token, token_);
        view_.engine_viewers = e.cap_viewers || e.role_word[0] != 0;
        const bool watch_unknown = view_.asked_watch && !view_.engine_viewers;
        pthread_mutex_unlock(&lock_);
        if (watch_unknown)
        {
            // Asked to watch (a code, or a hand-off from the phone), and the host's engine is
            // from before viewers: it gave a player's seat. Leave before the controller could
            // reach the game, and say why.
            ws_.send_text("{\"leave\":1}");
            log("guest: asked to watch, and the host's engine has no viewers: leaving");
            set_phase(GuestView::refused, "watch_old");
            break;
        }
        host_restarting_ = false;
        // Before the first pad frame could go: a viewer's controller never reaches the game.
        take_role(e);
        log("guest: joined as %s %d (hevc %d, engine reads caps %d)", watching_.load() ? "a viewer, player" : "player",
            e.player, e.hevc, e.caps_known);
        sinks_.begin(e.hevc);
        joined_ = true;
        set_phase(GuestView::joined, "");
        break;
    }
    case proto::GuestEvent::refused:
        pthread_mutex_lock(&lock_);
        view_.tries_left = e.tries_left;
        pthread_mutex_unlock(&lock_);
        // A seat that ran out while we were away is the same as being let go.
        set_phase(token_[0] && !std::strcmp(e.why, "expired") ? GuestView::ended : GuestView::refused,
                  token_[0] && !std::strcmp(e.why, "expired") ? "lost" : e.why);
        break;
    case proto::GuestEvent::role:
    case proto::GuestEvent::viewer:
        // The host moved this guest between a seat and watching, or a viewer's picture is
        // paused or back: on this same socket, nothing to reconnect.
        take_role(e);
        break;
    case proto::GuestEvent::seat_ask:
        // the host's engine answered this viewer's ask for a seat
        pthread_mutex_lock(&lock_);
        role::seat_answer(view_.seat, e.sa_ok, e.sa_shown_s, e.sa_why, e.sa_retry_s, net::now_us());
        pthread_mutex_unlock(&lock_);
        log("guest: seat ask answered %s (%s, shown %d s, retry %d s)", e.sa_ok ? "ok" : "no", e.sa_why, e.sa_shown_s,
            e.sa_retry_s);
        break;
    case proto::GuestEvent::status:
        route_status(t, n);
        take_role(e); // every second: a move or a pause whose own message was missed
        pthread_mutex_lock(&lock_);
        view_.player = e.player || view_.role.viewer() ? e.player : view_.player;
        view_.rtt_ms = e.rtt_ms;
        copy(view_.host, sizeof view_.host, e.host);
        copy(view_.plays_as, sizeof view_.plays_as, e.plays_as);
        copy(view_.host_user, sizeof view_.host_user, e.host_user);
        copy(view_.codec_warning, sizeof view_.codec_warning, e.codec_warning);
        view_.block_system = e.block_system;
        view_.stream_seat = e.stream_seat;
        view_.move_first = e.move_first;
        view_.took_host = e.took_host;
        view_.wait_profile = e.wait_profile;
        copy(view_.pick, sizeof view_.pick, e.pick);
        view_.queue_pos = e.queue_pos;
        view_.host_pick = e.host_pick;
        copy(view_.free_guest, sizeof view_.free_guest, e.free_guest);
        view_.picker = e.picker;
        view_.guard_on_host = e.guard_on_host;
        view_.guard_blocked = e.guard_blocked;
        view_.auto_given = e.auto_given;
        copy(view_.guard_host, sizeof view_.guard_host, e.guard_host);
        ++view_.statuses;
        pthread_mutex_unlock(&lock_);
        break;
    case proto::GuestEvent::rumble_light:
        if (e.has_rumble)
            sinks_.rumble(e.rumble_lr[0], e.rumble_lr[1]);
        if (e.has_light)
            sinks_.light(e.light_rgb[0], e.light_rgb[1], e.light_rgb[2]);
        break;
    case proto::GuestEvent::bye:
        log("guest: bye %s", e.why);
        // This guest's own change of way moved the seat (docs/ROUTES.md §4): the new socket
        // takes over, or the session comes back with its token. Never the end of the game.
        if (!std::strcmp(e.why, "replaced") && replaced_by_own_switch())
            break;
        // The host's game stopped: the place is kept while they may start again, so come back
        // with the token (the engine answers "waiting" until they do), as the web page does.
        if (!std::strcmp(e.why, "host_stopped") && token_[0] && !released_.load())
        {
            host_restarting_ = true;
            set_phase(GuestView::waiting, e.why);
            break;
        }
        set_phase(GuestView::ended, e.why);
        break;
    case proto::GuestEvent::pong:
    {
        const std::uint64_t now = net::now_us();
        const std::uint64_t sent = static_cast<std::uint64_t>(e.pong_t * 1000.0);
        route_answer(static_cast<std::uint32_t>(static_cast<std::uint64_t>(e.pong_t)));
        if (sent && now >= sent)
        {
            const std::uint64_t rtt = now - sent;
            pthread_mutex_lock(&lock_);
            view_.rtt_ms = static_cast<int>(rtt / 1000);
            pthread_mutex_unlock(&lock_);
            if (e.has_engine_us)
            {
                const std::int64_t off = static_cast<std::int64_t>(e.engine_us) -
                                         static_cast<std::int64_t>(sent + rtt / 2);
                // keep a steady estimate: take a new one only when it is close or the first
                if (!have_offset_ || rtt < 20000)
                    offset_us_ = off, have_offset_ = true;
            }
        }
        break;
    }
    case proto::GuestEvent::none:
        break;
    }
}

void Guest::handle_binary(const std::uint8_t *d, std::size_t n) noexcept
{
    route_heard();
    if (n < 1 || !joined_.load())
        return;
    switch (d[0])
    {
    case 0:
        sinks_.video_header(d + 1, n - 1);
        break;
    case 1:
        sinks_.video(d + 1, n - 1, 0);
        break;
    case 7:
        if (n > 9)
        {
            std::uint64_t t = 0;
            for (int k = 0; k < 8; ++k)
                t = t << 8 | d[1 + k];
            sinks_.video(d + 9, n - 9, t);
            route_picture(t);
            if (have_offset_)
            {
                const std::int64_t delay =
                    static_cast<std::int64_t>(net::now_us()) + offset_us_ - static_cast<std::int64_t>(t);
                pthread_mutex_lock(&lock_);
                view_.delivery_ms = static_cast<int>(delay / 1000);
                pthread_mutex_unlock(&lock_);
            }
        }
        break;
    case 3:
        sinks_.audio_header(d + 1, n - 1);
        break;
    case voice::kDown:
    {
        voice::Item it[voice::kMaxSpeakers + 1];
        const int k = voice::parse_down(d, n, it, voice::kMaxSpeakers + 1);
        for (int i = 0; i < k; ++i)
            sinks_.voice(it[i].speaker, it[i].seq, it[i].opus, it[i].len);
        if (k > 0)
        {
            pthread_mutex_lock(&lock_);
            view_.voice_in += static_cast<unsigned>(k);
            pthread_mutex_unlock(&lock_);
        }
        return;
    }
    case 4:
        if (n > 3)
        {
            sinks_.audio(static_cast<std::uint16_t>(d[1] << 8 | d[2]), d + 3, n - 3);
            pthread_mutex_lock(&lock_);
            ++view_.sounds;
            pthread_mutex_unlock(&lock_);
        }
        return;
    default:
        return;
    }
    if (d[0] == 1 || d[0] == 7)
    {
        pthread_mutex_lock(&lock_);
        ++view_.pictures;
        pthread_mutex_unlock(&lock_);
    }
}
} // namespace play
