// PS5Upload Play - the app's network side on a computer, for tests and debugging:
//   play-cli discover
//   play-cli join ADDR PORT [CODE] [--seconds N] [--dump FILE] [--leave-after N]
//   play-cli companion ADDR PORT [TOKEN] [--pair] [--seconds N] [--invite] [--allow-first]
//                     [--host-voice N] (the host's voice on the TV: N frames sent, the room's heard)
//                     [--host-room]   (Host a room: Remote Play and the room in one go)
//                     [--assign-first] (the first player waiting for a PS5 user gets one: first the
//                                       user they are refused, then the list's preselected one)
//   play-cli room HUB_URL SECRET_FILE [--seconds N] [--invites N]
//   play-cli handoff HUB_URL SECRET_FILE [--own PORT] [--hub URL] [--seconds N]   (an invite from the phone, played)
//   play-cli again ADDR PORT PASS [--link ROOM,FP,KEY] [--own PORT] [--hub URL] [--no-direct] [--seconds N]
//   play-cli join ... [--via rooms|friends|nearby] [--password PW] [--pk KEY] [--device D] [--name N]
//                     [--quick ID] [--text T] [--talk N] [--group TOKEN --no-media] [--lobby PORT:ROOM]
//                     [--watch] [--ask-seat N]   (ask to watch; a viewer asks for a seat N times)
//   play-cli join "" 0 --hub HUB_WS_URL [--rtc ROOM,FP] [--rtc-lobby ROOM] ...
//                     (over the internet by itself: the app's own WebRTC way, docs/ROUTES.md; on
//                     loopback unless PLAY_RTC_REAL_IPS=1)
//   play-cli rooms HUB_WS_URL [--friends LOBBY,...] [--details ROOM] [--private] [--seconds N]   (the Join list;
//                                --private: its Private tab)
// The same guest and companion code as the console's; pictures and sound are counted (and the
// pictures optionally written out as an Annex-B file to check with ffmpeg).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../src/app/assign_list.hpp"
#include "../src/app/companion.hpp"
#include "../src/app/guest.hpp"
#include "../src/app/helper.hpp"
#include "../src/app/host_start.hpp"
#include "../src/app/log.hpp"
#include "../src/app/route_pick.hpp"
#include "../src/app/rooms_net.hpp"
#include "../src/core/proto.hpp"
#include "../src/app/waiting_room.hpp"

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>

using namespace play;

namespace
{
class CountSinks final : public GuestSinks
{
  public:
    FILE *dump = nullptr;
    unsigned headers = 0, pictures = 0, keyframes = 0, sounds = 0, rumbles = 0, lights = 0;
    bool hevc = false, need_key = true;
    std::uint64_t bytes = 0;
    void begin(bool h) override
    {
        hevc = h;
        need_key = true;
        std::printf("begin hevc=%d\n", h);
    }
    void end() override
    {
        std::printf("end\n");
    }
    void video_header(const std::uint8_t *d, std::size_t n) override
    {
        ++headers;
        if (dump)
            std::fwrite(d, 1, n, dump);
    }
    void video(const std::uint8_t *d, std::size_t n, std::uint64_t) override
    {
        ++pictures;
        bytes += n;
        if (proto::is_keyframe(d, n, hevc))
        {
            ++keyframes;
            need_key = false;
        }
        if (dump && !need_key)
            std::fwrite(d, 1, n, dump);
    }
    void audio_header(const std::uint8_t *, std::size_t) override
    {
    }
    void audio(std::uint16_t, const std::uint8_t *, std::size_t) override
    {
        ++sounds;
    }
    void rumble(std::uint8_t l, std::uint8_t r) override
    {
        ++rumbles;
        std::printf("rumble %u %u\n", l, r);
    }
    void light(std::uint8_t r, std::uint8_t g, std::uint8_t b) override
    {
        ++lights;
        std::printf("light %u %u %u\n", r, g, b);
    }
    bool wants_keyframe() override
    {
        return need_key;
    }
    void stats(char *out, std::size_t cap) override
    {
        std::snprintf(out, cap, "\"frames\":%u,\"dropped\":0,\"decoder\":\"native\",\"snd\":\"native\",\"snd_decoded\":%u",
                      pictures, sounds);
    }
    unsigned voices = 0, speakers_seen = 0;
    void voice(std::uint8_t speaker, std::uint16_t, const std::uint8_t *, std::size_t) override
    {
        ++voices;
        speakers_seen |= 1u << (speaker & 31);
    }
};

std::uint8_t big[8u << 20];

int arg_int(int argc, char **argv, const char *name, int fallback)
{
    for (int i = 1; i + 1 < argc; ++i)
        if (!std::strcmp(argv[i], name))
            return std::atoi(argv[i + 1]);
    return fallback;
}
const char *arg_str(int argc, char **argv, const char *name)
{
    for (int i = 1; i + 1 < argc; ++i)
        if (!std::strcmp(argv[i], name))
            return argv[i + 1];
    return nullptr;
}
bool has(int argc, char **argv, const char *name)
{
    for (int i = 1; i < argc; ++i)
        if (!std::strcmp(argv[i], name))
            return true;
    return false;
}

const char *phase_name(int p)
{
    static const char *n[] = {"idle",    "connecting", "asking", "waiting",    "joined",  "reconnecting",
                              "refused", "ended",      "failed", "name_taken", "password"};
    return p >= 0 && p < 11 ? n[p] : "?";
}

// Starts the guest and plays until --seconds (or --leave-after): the phases, the friend pass, the
// counts and the way, as the e2e test reads them.
int run_guest(Guest &guest, CountSinks &sinks, const char *addr, std::uint16_t port, const char *code, int argc,
              char **argv)
{
    const char *name = arg_str(argc, argv, "--name");
    guest.start(addr, port, code, name ? name : "play-cli", "13.0.0");
    bool told_friend = false, told_token = false, told_role = false;
    // Play Rooms: a quick message, a typed line, and N voice frames (push-to-talk held) once in
    const int quick = arg_int(argc, argv, "--quick", 0);
    const char *text = arg_str(argc, argv, "--text");
    int talk = arg_int(argc, argv, "--talk", 0);
    bool said = false, typed = false, notice_sent = false;
    std::uint32_t refused_seen = 0;
    std::uint64_t said_at = 0;
    std::uint16_t vseq = 0;
    std::uint32_t room_rev = 0;
    const int seconds = arg_int(argc, argv, "--seconds", 10);
    const int leave_after = arg_int(argc, argv, "--leave-after", -1);
    // many controllers: the first player leaves after N s, the others from this PS5 play on
    const int release_after = arg_int(argc, argv, "--release-after", -1);
    bool released = false;
    // a viewer asks for a seat (13.0.10): --ask-seat N asks, 0.4 s apart
    int seat_asks = arg_int(argc, argv, "--ask-seat", 0);
    std::uint32_t seat_rev = 0;
    std::uint64_t seat_last = 0;
    const std::uint64_t t0 = net::now_us();
    int last_phase = -1;
    std::uint32_t tick = 0;
    while (guest.running())
    {
        const auto v = guest.view();
        if (v.phase != last_phase)
        {
            std::printf("phase %s %s\n", phase_name(v.phase), v.why);
            std::fflush(stdout);
            last_phase = v.phase;
        }
        if (v.phase == GuestView::joined && v.token[0] && !told_token)
        {
            told_token = true;
            std::printf("token %s player %d\n", v.token, v.player);
            std::fflush(stdout);
        }
        if (v.friend_pass[0] && !told_friend)
        {
            told_friend = true;
            std::printf("friend %s\n", v.friend_pass);
            std::fflush(stdout);
        }
        const double t = static_cast<double>(net::now_us() - t0) / 1e6;
        if (v.phase == GuestView::name_taken)
        {
            std::printf("suggest %s\n", v.suggest);
            std::fflush(stdout);
        }
        // the notice accepted on this device reaches the engine once (the app does this too)
        if (v.phase == GuestView::joined && v.room.comms_known && !v.room.accepted && has(argc, argv, "--notice") &&
            !notice_sent)
            notice_sent = guest.send_notice(1);
        if (v.phase == GuestView::joined && v.room.refused_rev != refused_seen)
        {
            refused_seen = v.room.refused_rev;
            std::printf("refused %s %s\n", v.room.refused_what, v.room.refused_why);
            std::fflush(stdout);
        }
        if (v.phase == GuestView::joined && v.room.known && room_rev == 0)
        {
            room_rev = 1;
            std::printf("room name=%s players=%d chat=%s voice=%s you_rtt=%d\n", v.room.name, v.room.n_players,
                        v.room.chat, v.room.voice, v.room.you_rtt);
            std::fflush(stdout);
        }
        if (v.phase == GuestView::joined && !said && v.room.known && (v.room.accepted || !has(argc, argv, "--notice")))
        {
            said = true;
            said_at = net::now_us();
            if (quick)
                std::printf("quick sent %d\n", guest.send_quick(quick) ? 1 : 0);
            if (text && quick)
                std::printf("text now %d\n", guest.send_text(text) ? 1 : 0); // too soon: Slow down
            if (talk)
            {
                guest.send_mic("on"); // the mic on first, as the Room menu does
                guest.send_mic("ptt_down");
            }
        }
        if (v.phase == GuestView::joined && said && !typed && text && net::now_us() - said_at > 2100000)
        {
            typed = true;
            std::printf("text sent %d\n", guest.send_text(text) ? 1 : 0);
        }
        if (v.phase == GuestView::joined && said && talk > 0 && tick % 1 == 0)
        {
            // a 20 ms frame of stand-in Opus (the engine forwards bytes, it never decodes)
            std::uint8_t op[40];
            for (int i = 0; i < 40; ++i)
                op[i] = static_cast<std::uint8_t>(vseq + i);
            guest.send_voice(vseq++, 180, op, sizeof op);
            if (--talk == 0)
                guest.send_mic("ptt_up");
        }
        if (v.phase == GuestView::joined)
        {
            // a pad: cross pressed every other half second, the left stick moving
            proto::PadState s;
            s.buttons = (tick / 25) % 2 ? proto::pad::kCross : 0;
            s.lx = static_cast<std::uint8_t>(tick * 3);
            guest.send_pad(s);
            ++tick;
        }
        if (v.phase == GuestView::joined && v.role.known && !told_role)
        {
            told_role = true;
            std::printf("role %s engine_viewers=%d\n", v.role.viewer() ? "viewer" : "player", v.engine_viewers ? 1 : 0);
            std::fflush(stdout);
        }
        if (v.seat.rev != seat_rev)
        {
            seat_rev = v.seat.rev;
            std::printf("seat_ask said=%d why=%s shown=%d retry=%d\n", static_cast<int>(v.seat.said),
                        v.seat.why[0] ? v.seat.why : "-", v.seat.shown_s, v.seat.retry_s);
            std::fflush(stdout);
        }
        if (seat_asks > 0 && v.phase == GuestView::joined && v.role.known && net::now_us() - seat_last > 400000)
        {
            seat_last = net::now_us();
            --seat_asks;
            std::printf("seat_ask sent %d\n", guest.ask_seat() ? 1 : 0);
            std::fflush(stdout);
        }
        if (release_after >= 0 && t >= release_after && !released && v.phase == GuestView::joined)
        {
            released = true;
            std::printf("release sent %d\n", guest.release() ? 1 : 0);
            std::fflush(stdout);
        }
        if ((leave_after >= 0 && t >= leave_after) || t >= seconds)
            guest.leave();
        net::sleep_ms(20);
    }
    guest.join();
    const auto v = guest.view();
    std::printf("phase %s %s\n", phase_name(v.phase), v.why);
    if (v.phase == GuestView::name_taken)
        std::printf("suggest %s\n", v.suggest);
    std::printf("result player=%d headers=%u pictures=%u keyframes=%u bytes=%llu sounds=%u rumbles=%u lights=%u pads=%llu rtt=%d delivery_ms=%d\n",
                v.player, sinks.headers, sinks.pictures, sinks.keyframes, static_cast<unsigned long long>(sinks.bytes),
                sinks.sounds, sinks.rumbles, sinks.lights, static_cast<unsigned long long>(v.pads_sent), v.rtt_ms,
                v.delivery_ms);
    {
        chat::Log log;
        guest.chat_copy(log);
        std::printf("chat lines=%d unread=%d note=%s voice_in=%u voice_out=%u speakers=%x tries_left=%d lobby=%s "
                    "people=%d you=%d kbps=%d mic=%d\n",
                    log.size(), v.chat_unread, v.chat_note[0] ? v.chat_note : "-", sinks.voices, v.voice_out,
                    sinks.speakers_seen, v.tries_left, v.lobby[0] ? v.lobby : "-", v.room.n_people, v.room.you_sid,
                    v.room.kbps, v.room.mic_on ? 1 : 0);
        for (int i = 0; i < log.size(); ++i)
            std::printf("chat %s q=%d t=%s mine=%d id=%lld\n", log.at(i).from, log.at(i).quick, log.at(i).text,
                        log.at(i).mine, log.at(i).id);
    }
    std::printf("route way=%s tier=%s switches=%d backups=%d why=%s bridged=%d\n",
                v.route < 0 ? "none" : route::kind_word(static_cast<route::Kind>(v.route)),
                route::tier_word(static_cast<route::Tier>(v.tier)), v.route_switches, v.backups,
                v.route_why[0] ? v.route_why : "-", v.bridged ? 1 : 0);
    if (sinks.dump)
        std::fclose(sinks.dump);
    return 0;
}

int join(int argc, char **argv)
{
    if (argc < 4)
        return 2;
    const char *code = argc > 4 && argv[4][0] != '-' ? argv[4] : "";
    CountSinks sinks;
    if (const char *f = arg_str(argc, argv, "--dump"))
        sinks.dump = std::fopen(f, "wb");
    static Guest guest(sinks, big, sizeof big);
    // Easy join (docs/EASY_JOIN.md): --invite KEY, --again PASS, --remember, --path P.
    JoinExtras x;
    x.remember = has(argc, argv, "--remember");
    if (const char *k = arg_str(argc, argv, "--invite"))
        std::snprintf(x.invite, sizeof x.invite, "%s", k);
    if (const char *p = arg_str(argc, argv, "--again"))
        std::snprintf(x.again, sizeof x.again, "%s", p);
    if (const char *p = arg_str(argc, argv, "--path"))
        std::snprintf(x.path, sizeof x.path, "%s", p);
    // Play Rooms
    if (const char *p = arg_str(argc, argv, "--via"))
        std::snprintf(x.via, sizeof x.via, "%s", p);
    if (const char *p = arg_str(argc, argv, "--password"))
        std::snprintf(x.password, sizeof x.password, "%s", p);
    if (const char *p = arg_str(argc, argv, "--pk"))
        std::snprintf(x.pk, sizeof x.pk, "%s", p);
    std::snprintf(x.device, sizeof x.device, "%s", arg_str(argc, argv, "--device") ? arg_str(argc, argv, "--device") : "AAECAwQFBgcICQoLDA0ODw");
    if (const char *p = arg_str(argc, argv, "--group"))
        std::snprintf(x.group, sizeof x.group, "%s", p);
    x.no_media = has(argc, argv, "--no-media");
    // asks to watch (a code with "Watch only", a hand-off with role viewer)
    x.viewer = has(argc, argv, "--watch");
    // the hub this app's own internet way signals through
    if (const char *h = arg_str(argc, argv, "--hub"))
        std::snprintf(x.hub, sizeof x.hub, "%s", h);
    guest.set_extras(x);
    // --way KIND:PORT (lan, tailscale, internet) on 127.0.0.1, any number: the ways to check and
    // keep (docs/ROUTES.md); --bridge PORT:ROOM:FP: an internet invite through a stand-in bridge.
    route::Candidate ways[route::Selector::kMax];
    int n_ways = 0;
    for (int i = 1; i + 1 < argc && n_ways < route::Selector::kMax; ++i)
    {
        if (!std::strcmp(argv[i], "--way"))
        {
            char kind[16] = {};
            unsigned port = 0;
            const char *colon = std::strchr(argv[i + 1], ':');
            if (!colon || colon - argv[i + 1] >= 15)
                continue;
            std::memcpy(kind, argv[i + 1], static_cast<std::size_t>(colon - argv[i + 1]));
            port = static_cast<unsigned>(std::atoi(colon + 1));
            route::Candidate c;
            std::snprintf(c.addr, sizeof c.addr, "127.0.0.1");
            c.port = static_cast<std::uint16_t>(port);
            c.kind = !std::strcmp(kind, "tailscale") ? route::Kind::tailscale
                     : !std::strcmp(kind, "internet") ? route::Kind::internet
                                                       : route::Kind::lan;
            ways[n_ways++] = c;
        }
        else if (!std::strcmp(argv[i], "--lobby"))
        {
            // PORT:ROOM: a public room's lobby through a stand-in bridge (docs/ROOMS.md)
            const char *colon = std::strchr(argv[i + 1], ':');
            if (!colon)
                continue;
            route::Candidate c;
            c.kind = route::Kind::internet;
            c.way = route::Way::bridge;
            c.lobby = true;
            std::snprintf(c.addr, sizeof c.addr, "127.0.0.1");
            c.port = static_cast<std::uint16_t>(std::atoi(argv[i + 1]));
            std::snprintf(c.room, sizeof c.room, "%s", colon + 1);
            ways[n_ways++] = c;
        }
        else if (!std::strcmp(argv[i], "--rtc-lobby") || !std::strcmp(argv[i], "--rtc"))
        {
            // this app's own way across the internet: a room's lobby (knock first), or an
            // internet invite's ROOM,FP
            route::Candidate c;
            c.kind = route::Kind::internet;
            c.way = route::Way::rtc;
            c.lobby = !std::strcmp(argv[i], "--rtc-lobby");
            std::snprintf(c.room, sizeof c.room, "%s", argv[i + 1]);
            if (char *comma = std::strchr(c.room, ','))
                *comma = 0;
            if (const char *comma = std::strchr(argv[i + 1], ','))
                std::snprintf(c.fp, sizeof c.fp, "%s", comma + 1);
            ways[n_ways++] = c;
        }
        else if (!std::strcmp(argv[i], "--bridge"))
        {
            char spec[160];
            std::snprintf(spec, sizeof spec, "%s", argv[i + 1]);
            char *a = std::strchr(spec, ':');
            char *b = a ? std::strchr(a + 1, ':') : nullptr;
            if (!a || !b)
                continue;
            *a = *b = 0;
            if (route_bridge("127.0.0.1", static_cast<std::uint16_t>(std::atoi(spec)), a + 1, b + 1, ways[n_ways]))
                ++n_ways;
        }
    }
    if (n_ways)
        guest.set_routes(ways, n_ways);
    return run_guest(guest, sinks, argv[2], static_cast<std::uint16_t>(std::atoi(argv[3])), code, argc, argv);
}

void on_token(const char *addr, std::uint16_t port, const char *token, void *)
{
    std::printf("token %s:%u %s\n", addr, port, token[0] ? "(new)" : "(cleared)");
    std::fflush(stdout);
    if (const char *f = std::getenv("PLAY_CLI_TOKEN_FILE"))
        if (FILE *fp = std::fopen(f, "w"))
        {
            std::fputs(token, fp);
            std::fclose(fp);
        }
}

std::atomic<unsigned> host_heard{0}, host_speakers{0};
void count_host_voice(std::uint8_t speaker, std::uint16_t, const std::uint8_t *, std::size_t) noexcept
{
    host_heard.fetch_add(1);
    host_speakers.fetch_or(1u << (speaker & 31));
}

int companion(int argc, char **argv)
{
    if (argc < 4)
        return 2;
    const char *token = argc > 4 && argv[4][0] != '-' ? argv[4] : "";
    static Companion c(big, sizeof big);
    c.set_voice_out(count_host_voice);
    c.set_hello(arg_str(argc, argv, "--grant") ? arg_str(argc, argv, "--grant") : "",
                arg_str(argc, argv, "--app-id") ? arg_str(argc, argv, "--app-id") : "");
    c.start(argv[2], static_cast<std::uint16_t>(std::atoi(argv[3])), token, "13.0.0", on_token, nullptr);
    const int seconds = arg_int(argc, argv, "--seconds", 10);
    const bool want_pair = has(argc, argv, "--pair");
    const bool want_invite = has(argc, argv, "--invite");
    const bool allow_first = has(argc, argv, "--allow-first");
    const bool room_intents = has(argc, argv, "--room-intents");
    // Play Rooms: answer the first ask "let all from that PS5 in" / "It's me", start a ready check
    const bool group_first = has(argc, argv, "--allow-group-first");
    const bool me_first = has(argc, argv, "--its-me-first");
    const bool ready = has(argc, argv, "--ready-check");
    // "Host a room" (13.0.10): friends, 2 playing, 1 watching, a password, as the second user
    const bool host_room = has(argc, argv, "--host-room");
    bool sent_host = false;
    // Choose a user (13.1.11): the users read, then the host's own (refused), then the list's own
    const bool assign_first = has(argc, argv, "--assign-first");
    int assign_step = 0;
    // Quick Play (13.1.12): each player's pick said; then take back the chooser's controller, give
    // the stopped one's back, a new turn for one that ran out, and every controller back at once
    const bool quick_play = has(argc, argv, "--quick-play");
    int qp_step = 0;
    // The host's voice on the TV (13.1.13): the voice link with the notice, the mic on, N frames.
    int host_voice = arg_int(argc, argv, "--host-voice", 0);
    bool voice_asked = false, voice_mic = false;
    std::uint16_t hv_seq = 0;
    char host_stage[48] = {};
    bool sent_ready = false;
    bool sent_room = false;
    bool asked_pair = false, asked_invite = false;
    std::uint32_t rev = 0;
    int phase = -1;
    const std::uint64_t t0 = net::now_us();
    while (net::now_us() - t0 < static_cast<std::uint64_t>(seconds) * 1000000)
    {
        const auto v = c.view();
        if (room_intents && !sent_room && v.phase == CompanionView::paired)
        {
            // Play Rooms host controls (the design's 5): visibility, a password, chat and voice
            // modes, a mute, remove + block, unblock, let a PS5's group in
            sent_room = true;
            c.room_set("visibility", "\"public\"");
            c.room_set("password", "\"hunter22\"");
            c.room_set("chat", "\"quick\"");
            c.room_set("voice", "\"ptt\"");
            c.mute(2, true, false);
            c.kick_block(2, "room");
            c.unblock("9C11");
            c.allow_group(7);
            c.chat_quick(5, 1);
        }
        if (host_voice > 0 && v.phase == CompanionView::paired && v.doc.host_voice)
        {
            if (!voice_asked)
                voice_asked = c.voice_link(true, 1);
            else if (!voice_mic)
                voice_mic = c.room_mic("on");
            else if (std::strcmp(c.talk().mic_from, "tv") == 0)
            {
                // a 20 ms frame of stand-in Opus (the engine forwards bytes, it never decodes)
                std::uint8_t op[32];
                for (int i = 0; i < 32; ++i)
                    op[i] = static_cast<std::uint8_t>(hv_seq + i);
                if (c.send_voice(hv_seq, 170, op, sizeof op))
                    ++hv_seq;
                if (--host_voice == 0)
                    std::printf("host_voice sent=%u\n", static_cast<unsigned>(hv_seq));
            }
        }
        if (host_room && !sent_host && v.phase == CompanionView::paired && v.doc.can_host)
        {
            host_start::Plan p = host_start::from_doc(v.doc);
            p.vis = 0;
            p.players = 2;
            p.viewers = 1;
            p.pw = 1;
            std::snprintf(p.password, sizeof p.password, "hunter22");
            const char *couch[] = {"play-cli"};
            const int other = host_start::other_user(v.doc, couch, 1);
            std::printf("host_users n=%d clash=%d other=%s\n", v.doc.n_rp_users,
                        host_start::on_couch(host_start::rp_user(v.doc, p), couch, 1),
                        other >= 0 ? v.doc.rp_users[other].name : "-");
            if (other >= 0)
                host_start::pick_user(v.doc, p, other);
            char b[420];
            sent_host = c.host_start(b, host_start::intent(b, sizeof b, p, v.doc.room.password));
            std::printf("host_sent %d\n", sent_host);
            std::fflush(stdout);
        }
        {
            char now[48];
            std::snprintf(now, sizeof now, "%s %s", v.hosting.stage, v.hosting.error[0] ? v.hosting.error : "-");
            if (v.hosting.stage[0] && std::strcmp(now, host_stage))
            {
                std::snprintf(host_stage, sizeof host_stage, "%s", now);
                std::printf("hosting %s\n", host_stage);
                std::fflush(stdout);
            }
        }
        static char last_err[32] = {};
        if (std::strcmp(v.last_error, last_err))
        {
            std::snprintf(last_err, sizeof last_err, "%s", v.last_error);
            if (last_err[0])
            {
                std::printf("intent_error %s\n", last_err);
                std::fflush(stdout);
            }
        }
        if (v.phase != phase)
        {
            static const char *n[] = {"idle", "connecting", "unpaired", "pairing", "paired", "retrying", "failed"};
            std::printf("phase %s %s %s\n", n[v.phase], v.why, v.auth);
            std::fflush(stdout);
            phase = v.phase;
        }
        if (v.phase == CompanionView::unpaired && want_pair && !asked_pair)
            asked_pair = c.pair();
        if (v.phase == CompanionView::pairing && asked_pair)
        {
            std::printf("pair_code %s\n", v.pair_code);
            std::fflush(stdout);
            asked_pair = false;
        }
        if (v.doc.rev != rev)
        {
            rev = v.doc.rev;
            const auto &d = v.doc;
            std::printf("doc paired=%d engine=%s v=%s console=%s playing=%d together=%d invite=%s asks=%d guests=%d rp=%d helper=%d block=%d max=%d\n",
                        d.paired, d.engine_name, d.engine_version, d.console_addr, d.playing, d.together_open,
                        d.code_display, d.n_asks, d.n_guests, d.rp_paired, d.helper_present, d.block_system_buttons,
                        d.max_players);
            std::printf("doc_user user=%s owner=%s\n", d.stream_user[0] ? d.stream_user : "-",
                        d.console_owner[0] ? d.console_owner : "-");
            for (int i = 0; i < d.n_asks; ++i)
                std::printf("doc_ask id=%lld name=%s came=%s tag=%s pw=%d group=%d own=%d\n", d.asks[i].id, d.asks[i].name,
                            d.asks[i].via[0] ? d.asks[i].via : "-", d.asks[i].tag[0] ? d.asks[i].tag : "-",
                            d.asks[i].password_ok, d.asks[i].group_size, d.asks[i].own);
            for (int i = 0; i < d.n_guests; ++i)
                std::printf("doc_guest player=%d name=%s came=%s tag=%s rooms=%d group=%lld muted=%d/%d\n",
                            d.guests[i].player, d.guests[i].name, d.guests[i].came[0] ? d.guests[i].came : "-",
                            d.guests[i].tag[0] ? d.guests[i].tag : "-", d.guests[i].from_rooms, d.guests[i].group,
                            d.guests[i].muted_voice, d.guests[i].muted_chat);
            if (d.room.known)
                std::printf("doc_room vis=%s pw=%d chat=%s voice=%s lock=%d friends=%d pwlets=%d\n", d.room.vis,
                            d.room.password, d.room.chat, d.room.voice, d.room.locked, d.room.approve_friends,
                            d.room.approve_password);
            std::fflush(stdout);
            if (want_invite && d.paired && !asked_invite)
                asked_invite = c.invite(false);
            if (allow_first && d.n_asks > 0)
                c.decide(d.asks[0].id, true);
            if (group_first && d.n_asks > 0)
                c.allow_group(d.asks[0].id);
            if (me_first && d.n_asks > 0)
                c.its_me(d.asks[0].id);
            if (ready && !sent_ready && d.n_guests > 0)
                sent_ready = c.ready_check();
            for (int i = 0; quick_play && i < d.n_guests; ++i)
                std::printf("pick player=%d id=%lld pick=%s queue=%d quick=%d user=%s host_picks=%d\n", d.guests[i].player,
                            d.guests[i].id, d.guests[i].pick[0] ? d.guests[i].pick : "-", d.guests[i].queue_pos,
                            d.guests[i].picked_quick, d.guests[i].picked_name[0] ? d.guests[i].picked_name : "-",
                            d.guests[i].host_picks);
            if (quick_play && d.host_fix)
                std::printf("host_fix user=%s\n", d.host_fix_user[0] ? d.host_fix_user : "-");
            static std::uint32_t qp_rev = 0;
            if (quick_play && d.n_guests && qp_step < 4 && d.rev != qp_rev)
            {
                qp_rev = d.rev;
                // one intent per status: the answer and the new picks come back before the next
                const long long take = d.guests[0].id;
                long long other = 0;
                for (int i = 0; i < d.n_guests; ++i)
                    if (!std::strcmp(d.guests[i].pick, "stopped") || !std::strcmp(d.guests[i].pick, "timed_out"))
                        other = d.guests[i].id;
                const bool sent = qp_step == 0   ? c.take_back(take)
                                  : qp_step == 1 ? c.give_back(other)
                                  : qp_step == 2 ? c.retry_pick(other)
                                                 : c.take_back_all();
                if (sent)
                    ++qp_step;
            }
            for (int i = 0; assign_first && i < d.n_guests; ++i)
            {
                const auto &g = d.guests[i];
                const assign::Need need = assign::need(d, g);
                if (need != assign::Need::none)
                    std::printf("assign_need player=%d need=%d users=%d\n", g.player, static_cast<int>(need), d.n_users);
                else if (g.user)
                    std::printf("assign_plays_as player=%d user=%s\n", g.player, g.user_name);
                if (need != assign::Need::choose)
                    continue;
                if (assign_step == 0)
                    assign_step = c.read_users() ? 1 : 0;
                else if (assign_step == 1 && d.n_users >= 0)
                {
                    assign::Option o[16];
                    const int n = assign::options(d, g, o, 16);
                    const int at = assign::preselect(o, n, g);
                    for (int k = 0; k < n; ++k)
                        std::printf("assign_option %s why=%d%s\n", o[k].name, static_cast<int>(o[k].why), k == at ? " first" : "");
                    // the host's own user is not in the list; asked anyway, PS5Upload refuses it
                    c.assign(g.id, d.host_user);
                    if (at >= 0)
                        c.assign(g.id, o[at].id);
                    assign_step = 2;
                }
                break;
            }
        }
        if (v.phase == CompanionView::failed)
            break;
        net::sleep_ms(50);
    }
    if (voice_asked)
    {
        const Companion::Talk t = c.talk();
        std::printf("host_talk link=1 mic_from=%s people=%d out=%u heard=%u speakers=%x\n", t.mic_from[0] ? t.mic_from : "-",
                    t.st.n_people, t.frames_out, host_heard.load(), host_speakers.load());
    }
    c.stop_and_wait(); // "app closed" goes out before the process ends
    return 0;
}

int helper_cmd(int argc, char **argv)
{
    if (argc < 3)
        return 2;
    helper::set_port(static_cast<std::uint16_t>(std::atoi(argv[2])));
    helper::Engine e[8];
    const int n = helper::mesh(e, 8);
    std::printf("mesh %d\n", n);
    for (int i = 0; i < n; ++i)
        std::printf("engine %s %s:%u tailnet=%d kind=%s preferred=%d\n", e[i].name, e[i].addr, e[i].port, e[i].tailnet,
                    e[i].kind, e[i].preferred);
    helper::Rp rp;
    std::printf("rp %d ready=%d service_on=%d needs_user=%d\n", helper::rp(rp), rp.ready, rp.service_on,
                rp.needs_user_permission);
    char err[32] = {};
    std::printf("enable %d ready=%d\n", helper::rp_enable(rp, err, sizeof err), rp.ready);
    helper::Pin pin;
    std::printf("pin %d %s %s %d\n", helper::pin_request(pin, err, sizeof err), pin.state, pin.pin, pin.seconds_left);
    std::printf("pin_get %d %s\n", helper::pin_get(pin), pin.state);
    std::printf("pin_cancel %d\n", helper::pin_cancel());
    std::uint16_t local = 0;
    std::printf("forward %d %u\n", helper::forward("100.101.102.103", 19113, &local, err, sizeof err), local);
    std::printf("forward_lan %d %s\n", helper::forward("192.168.1.20", 19113, &local, err, sizeof err), err);
    helper::set_port(9);
    std::printf("absent %d\n", helper::rp(rp));
    // app API 2 (13.0.0): the version, the one-time grants, Minion's intent
    helper::set_port(static_cast<std::uint16_t>(std::atoi(argv[2])));
    std::printf("api %d\n", helper::api_version());
    helper::Grant g[4];
    const int ng = helper::grants(g, 4);
    std::printf("grants %d %s %s %.8s\n", ng, ng ? g[0].name : "-", ng ? g[0].engine_id : "-", ng ? g[0].grant : "-");
    std::printf("grants_again %d\n", helper::grants(g, 4));
    char what[16];
    std::printf("intent %d %s\n", helper::intent(what, sizeof what), what);
    std::printf("intent_again %d\n", helper::intent(what, sizeof what));
    std::printf("mesh_id %s\n", n ? e[0].id : "-");
    return 0;
}

int discover()
{
    net::Answer a[16];
    const int n = net::discover(nullptr, 0, 1500, a, 16);
    for (int i = 0; i < n; ++i)
    {
        char ip[16];
        net::ip_text(a[i].ip_be, ip);
        std::printf("found %s:%u name=%s version=%s id=%s together=%d\n", ip, a[i].info.port, a[i].info.name,
                    a[i].info.version, a[i].info.id, a[i].info.together);
    }
    std::printf("found %d\n", n);
    return 0;
}

// The waiting room (docs/EASY_JOIN.md) against a hub: play-cli room URL SECRET_FILE [--seconds N]
// [--invites N] [--bridge-here]. --invites: done once that many invites came (else at --seconds), so a test waits
// for what it checks rather than a fixed time a busy computer may not keep to.
int room(int argc, char **argv)
{
    if (argc < 4)
        return 2;
    static WaitingRoom r;
    r.init(argv[3], argv[2]);
    // --bridge-here: this home has a PS5Upload that plays rooms over the internet (App sets it from
    // discovery)
    r.set_bridge(has(argc, argv, "--bridge-here"));
    r.arm();
    const int seconds = arg_int(argc, argv, "--seconds", 20);
    const int want = arg_int(argc, argv, "--invites", 0);
    int invites = 0;
    const std::uint64_t t0 = net::now_us();
    int state = -1;
    char code[8] = {};
    while (net::now_us() - t0 < static_cast<std::uint64_t>(seconds) * 1000000 && (!want || invites < want))
    {
        const auto v = r.view();
        if (v.state != state)
        {
            static const char *n[] = {"off", "connecting", "ready", "offline"};
            std::printf("state %s room=%s qr=%s\n", n[v.state], v.room, v.qr);
            std::fflush(stdout);
            state = v.state;
        }
        // the console code on the TV (13.1.13): each new one the hub took
        if (std::strcmp(v.code, code))
        {
            std::memcpy(code, v.code, sizeof code);
            std::printf("code %s show=%s\n", code[0] ? code : "-", v.code_show[0] ? v.code_show : "-");
            std::fflush(stdout);
        }
        invite::Invite inv;
        while (r.take(inv))
        {
            std::printf("invite key=%s name=%s routes=%d", inv.key, inv.name, inv.n_routes);
            if (inv.n_routes)
                std::printf(" route=%s:%u path=%s", inv.routes[0].dial_addr, inv.routes[0].dial_port,
                            inv.routes[0].path);
            std::printf(" from_tv=%d internet=%d viewer=%d watch_ok=%d code=%s pw=%d lobby=%s\n", inv.nonce[0] != 0,
                        inv.internet, inv.viewer, inv.watch_ok, inv.code[0] ? inv.code : "-", inv.password[0] != 0,
                        inv.lobby[0] ? inv.lobby : "-");
            std::fflush(stdout);
            ++invites;
        }
        net::sleep_ms(50);
    }
    r.stop();
    std::printf("done\n");
    return 0;
}

// --own PORT: this home's PS5Upload on 127.0.0.1 (as discovery would have found it), through the
// app's own choice (own_engine). False when not given.
bool own_from_args(int argc, char **argv, char *addr, std::size_t cap, std::uint16_t *port)
{
    const int p = arg_int(argc, argv, "--own", 0);
    if (p <= 0)
        return false;
    net::Answer a{};
    net::resolve("127.0.0.1", &a.ip_be);
    a.info.port = static_cast<std::uint16_t>(p);
    std::snprintf(a.info.version, sizeof a.info.version, "%s", "13.0.0");
    std::snprintf(a.info.name, sizeof a.info.name, "%s", "This home's PS5Upload");
    return own_engine(&a, 1, addr, cap, port);
}

// The phone hands an invite to the app's waiting room, and the app plays it as App::join_invite
// does (docs/ROUTES.md §6): play-cli handoff HUB_URL SECRET_FILE [--own PORT] [--seconds N]
int handoff(int argc, char **argv)
{
    if (argc < 4)
        return 2;
    char own[64] = {};
    std::uint16_t own_port = 0;
    const bool have_own = own_from_args(argc, argv, own, sizeof own, &own_port);
    static WaitingRoom r;
    r.init(argv[3], argv[2]);
    r.set_bridge(have_own);
    r.arm();
    const std::uint64_t t0 = net::now_us();
    invite::Invite inv;
    bool got = false;
    int state = -1;
    while (!got && net::now_us() - t0 < 15000000)
    {
        const auto v = r.view();
        if (v.state != state)
        {
            static const char *n[] = {"off", "connecting", "ready", "offline"};
            std::printf("state %s room=%s qr=%s\n", n[v.state], v.room, v.qr);
            std::fflush(stdout);
            state = v.state;
        }
        got = r.take(inv);
        net::sleep_ms(50);
    }
    r.stop();
    if (!got)
    {
        std::printf("no invite\n");
        return 1;
    }
    std::printf("invite key=%s routes=%d internet=%d room=%s fp=%s home=%s:%u\n", inv.key, inv.n_routes, inv.internet,
                inv.room, inv.fp, inv.home_addr, inv.home_port);
    route::Candidate ways[route::Selector::kMax];
    const int n = invite_ways(inv, have_own ? own : nullptr, own_port, ways, route::Selector::kMax);
    if (!n)
    {
        // App::join_invite says what it needs (S::inv_unreachable).
        std::printf("cannot play: unreachable\n");
        return 0;
    }
    for (int i = 0; i < n; ++i)
        std::printf("way %s %s:%u%s\n", route::kind_word(ways[i].kind), ways[i].addr, static_cast<unsigned>(ways[i].port),
                    ways[i].way == route::Way::bridge ? " bridge" : ways[i].way == route::Way::rtc ? " rtc" : "");
    CountSinks sinks;
    static Guest guest(sinks, big, sizeof big);
    JoinExtras x;
    x.remember = true;
    // the hub this app's own internet way signals through (none given: that way fails at once,
    // "hub", and the bridge is tried when there is one)
    if (const char *h = arg_str(argc, argv, "--hub"))
        std::snprintf(x.hub, sizeof x.hub, "%s", h);
    std::snprintf(x.invite, sizeof x.invite, "%s", inv.key);
    if (inv.n_routes)
        std::snprintf(x.path, sizeof x.path, "%s", inv.routes[0].path);
    guest.set_extras(x);
    guest.set_routes(ways, n);
    const bool direct = inv.n_routes > 0;
    return run_guest(guest, sinks, direct ? inv.routes[0].dial_addr : own,
                     direct ? inv.routes[0].dial_port : have_own ? own_port : 0, "", argc, argv);
}

// Play again with a remembered host as App::join_again does: play-cli again ADDR PORT PASS
// [--link ROOM,FP,KEY] [--own PORT] [--no-direct] [--seconds N]
int again(int argc, char **argv)
{
    if (argc < 5)
        return 2;
    Friend f;
    std::snprintf(f.addr, sizeof f.addr, "%s", argv[2]);
    f.port = static_cast<std::uint16_t>(std::atoi(argv[3]));
    std::snprintf(f.pass, sizeof f.pass, "%s", argv[4]);
    if (const char *l = arg_str(argc, argv, "--link"))
    {
        char spec[400];
        std::snprintf(spec, sizeof spec, "%s", l);
        char *a = std::strchr(spec, ',');
        char *b = a ? std::strchr(a + 1, ',') : nullptr;
        if (a && b)
        {
            *a = *b = 0;
            Friends::set_link(f, spec, a + 1, b + 1);
        }
    }
    char own[64] = {};
    std::uint16_t own_port = 0;
    const bool have_own = f.key[0] && own_from_args(argc, argv, own, sizeof own, &own_port);
    const bool direct = !has(argc, argv, "--no-direct");
    route::Candidate ways[route::Selector::kMax];
    const int n = again_ways(f, direct, have_own ? own : nullptr, own_port, ways, route::Selector::kMax);
    CountSinks sinks;
    static Guest guest(sinks, big, sizeof big);
    JoinExtras x;
    x.remember = false;
    std::snprintf(x.again, sizeof x.again, "%s", f.pass);
    if (const char *h = arg_str(argc, argv, "--hub"))
        std::snprintf(x.hub, sizeof x.hub, "%s", h);
    // over the internet (this app's own way or the bridge) the key asks: no pass from there
    if (f.key[0])
        std::snprintf(x.bridge_invite, sizeof x.bridge_invite, "%s", f.key);
    guest.set_extras(x);
    guest.set_routes(ways, n);
    return run_guest(guest, sinks, direct ? f.addr : own, direct ? f.port : own_port, "", argc, argv);
}
} // namespace

// The Join list's network side: the list (page 0, then more), friends' rooms, one Details.
int rooms_cmd(int argc, char **argv)
{
    if (argc < 3)
        return 2;
    static RoomsNet r;
    r.init(argv[2]);
    std::printf("base %s\n", r.base());
    r.start();
    rooms::Filter f;
    f.myver = false;
    bool priv = false;
    for (int i = 3; i < argc; ++i)
        priv = priv || !std::strcmp(argv[i], "--private");
    r.refresh(priv ? rooms::Tab::priv : rooms::Tab::pub, rooms::Sort::best, f);
    const char *lob[8], *names[8];
    int nl = 0;
    char fr[256] = {};
    if (const char *s = arg_str(argc, argv, "--friends"))
    {
        std::snprintf(fr, sizeof fr, "%s", s);
        for (char *p = fr; p && *p && nl < 8;)
        {
            lob[nl] = p;
            names[nl++] = "Friend";
            p = std::strchr(p, ',');
            if (p)
                *p++ = 0;
        }
        r.set_friends(lob, names, nl);
    }
    const int seconds = arg_int(argc, argv, "--seconds", 5);
    const char *det = arg_str(argc, argv, "--details");
    const std::uint64_t t0 = net::now_us();
    bool asked_more = false, asked_detail = false;
    while (net::now_us() - t0 < static_cast<std::uint64_t>(seconds) * 1000000)
    {
        const auto v = r.view();
        if (v.state == RoomsNet::State::ok && v.list.next > 0 && !asked_more)
            asked_more = true, r.more();
        if (det && v.state == RoomsNet::State::ok && !asked_detail)
        {
            for (int i = 0; i < v.list.n; ++i)
                if (!std::strcmp(v.list.cards[i].room, det))
                    r.details(v.list.cards[i]), asked_detail = true;
            if (!std::strncmp(det, "127.0.0.1:", 10) && !asked_detail)
            {
                rooms::Card c;
                c.group = rooms::Group::nearby;
                std::snprintf(c.addr, sizeof c.addr, "127.0.0.1");
                c.port = static_cast<std::uint16_t>(std::atoi(det + 10));
                r.details(c);
                asked_detail = true;
            }
        }
        net::sleep_ms(50);
    }
    r.stop_and_wait();
    const auto v = r.view();
    static const char *st[] = {"idle", "loading", "ok", "unreachable", "off"};
    static const char *ds[] = {"none", "loading", "ok", "old_host", "no_direct", "no_answer", "gone", "failed"};
    std::printf("rooms state=%s n=%d next=%d app_latest=%s friends=%d\n", st[static_cast<int>(v.state)], v.list.n,
                v.list.next, v.list.app_latest, v.n_friends);
    if (priv)
    {
        int nr = 0, np = 0;
        rooms::private_counts(v.list, &nr, &np);
        std::printf("private tab=%d rooms=%d players=%d\n", v.list.priv ? 1 : 0, nr, np);
    }
    for (int i = 0; i < v.list.n; ++i)
        std::printf("card %s %s in=%d max=%d pw=%d est=%d\n", v.list.cards[i].room, v.list.cards[i].name,
                    v.list.cards[i].in, v.list.cards[i].max, v.list.cards[i].pw, v.list.cards[i].est_ms);
    for (int i = 0; i < v.list.n_locked; ++i)
        std::printf("locked %s in=%d max=%d age=%d game=%s friend=%d\n", v.list.locked[i].lid, v.list.locked[i].in,
                    v.list.locked[i].max, v.list.locked[i].age_s, v.list.locked[i].game_title,
                    rooms::friend_has(v.list.locked[i], v.friends, v.n_friends) ? 1 : 0);
    for (int i = 0; i < v.n_friends; ++i)
        std::printf("friend %s in=%d game=%s\n", v.friends[i].room, v.friends[i].in, v.friends[i].game_title);
    std::printf("details %s host=%s players=%d measured=%d\n", ds[static_cast<int>(v.detail)], v.preview.host,
                v.preview.n_players, v.measured_ms);
    return 0;
}

int main(int argc, char **argv)
{
    // a line at a time: the tests read the output while it runs
    std::setvbuf(stdout, nullptr, _IOLBF, 0);
    if (argc >= 2 && !std::strcmp(argv[1], "rooms"))
        return rooms_cmd(argc, argv);
    log_open(std::getenv("PLAY_CLI_LOG"));
    net::init();
    if (argc >= 2 && !std::strcmp(argv[1], "join"))
        return join(argc, argv);
    if (argc >= 2 && !std::strcmp(argv[1], "companion"))
        return companion(argc, argv);
    if (argc >= 2 && !std::strcmp(argv[1], "discover"))
        return discover();
    if (argc >= 2 && !std::strcmp(argv[1], "helper"))
        return helper_cmd(argc, argv);
    if (argc >= 2 && !std::strcmp(argv[1], "room"))
        return room(argc, argv);
    if (argc >= 2 && !std::strcmp(argv[1], "handoff"))
        return handoff(argc, argv);
    if (argc >= 2 && !std::strcmp(argv[1], "again"))
        return again(argc, argv);
    std::fprintf(stderr, "usage: play-cli discover | join ADDR PORT [CODE] | companion ADDR PORT [TOKEN] [--pair]\n");
    return 2;
}
