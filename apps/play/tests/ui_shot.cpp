// PS5Upload Play - render every screen on a computer (BMP files) to check the layout:
//   ui-shot ASSETS_DIR OUT_DIR
// ASSETS_DIR holds font.bin, ui-bg.rgba and logo.rgba from the app build.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../src/app/app.hpp"
#include "../src/app/platform.hpp"
#include "../src/app/rooms_net.hpp"
#include "../src/ui/canvas.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>

using namespace play;

namespace
{
class NullSinks final : public GuestSinks
{
  public:
    void begin(bool) override {}
    void end() override {}
    void video_header(const std::uint8_t *, std::size_t) override {}
    void video(const std::uint8_t *, std::size_t, std::uint64_t) override {}
    void audio_header(const std::uint8_t *, std::size_t) override {}
    void audio(std::uint16_t, const std::uint8_t *, std::size_t) override {}
    void rumble(std::uint8_t, std::uint8_t) override {}
    void light(std::uint8_t, std::uint8_t, std::uint8_t) override {}
    bool wants_keyframe() override { return false; }
    void stats(char *out, std::size_t cap) override { std::snprintf(out, cap, "\"frames\":0"); }
};
NullSinks null_sinks;
std::uint8_t buf0[1 << 20], buf1[1 << 20];
std::uint32_t *presented = nullptr;
const char *assets_dir = ".";

std::uint8_t *slurp(const char *path, std::size_t *len)
{
    FILE *f = std::fopen(path, "rb");
    if (!f)
        return nullptr;
    std::fseek(f, 0, SEEK_END);
    const long n = std::ftell(f);
    std::fseek(f, 0, SEEK_SET);
    auto *d = static_cast<std::uint8_t *>(std::malloc(static_cast<std::size_t>(n)));
    *len = std::fread(d, 1, static_cast<std::size_t>(n), f);
    std::fclose(f);
    return d;
}

void write_bmp(const char *path, const std::uint32_t *px)
{
    FILE *f = std::fopen(path, "wb");
    if (!f)
        return;
    const int w = ui::kW, h = ui::kH;
    const std::uint32_t size = 54 + static_cast<std::uint32_t>(w * h * 3);
    std::uint8_t hdr[54] = {'B', 'M'};
    auto put = [&](int at, std::uint32_t v) {
        for (int k = 0; k < 4; ++k)
            hdr[at + k] = static_cast<std::uint8_t>(v >> (8 * k));
    };
    put(2, size);
    put(10, 54);
    put(14, 40);
    put(18, static_cast<std::uint32_t>(w));
    put(22, static_cast<std::uint32_t>(h));
    hdr[26] = 1;
    hdr[28] = 24;
    std::fwrite(hdr, 1, 54, f);
    static std::uint8_t row[ui::kW * 3];
    for (int y = h - 1; y >= 0; --y)
    {
        for (int x = 0; x < w; ++x)
        {
            const std::uint32_t p = px[y * w + x];
            row[x * 3] = static_cast<std::uint8_t>(p >> 16);
            row[x * 3 + 1] = static_cast<std::uint8_t>(p >> 8);
            row[x * 3 + 2] = static_cast<std::uint8_t>(p);
        }
        std::fwrite(row, 1, sizeof row, f);
    }
    std::fclose(f);
}
} // namespace

namespace play::platform
{
Input input() noexcept { return {}; }
void stream_pad(Guest *) noexcept {}
Chords chords() noexcept { return {}; }
Chords chords_peek() noexcept { return {}; }
void pad_to_menu(bool) noexcept {}
void ptt_on_create(bool) noexcept {}
void voice_allow(const voice::Allow &) noexcept {}
MicState mic_state() noexcept
{
    MicState m;
    m.open = true;
    m.silent = 0;
    return m;
}
void voice_volume(int, int, bool) noexcept {}
void voice_duck(int) noexcept {}
std::uint32_t voice_speaking() noexcept { return 0; }
void host_voice(Companion *) noexcept {}
void voice_packet(std::uint8_t, std::uint16_t, const std::uint8_t *, std::size_t) noexcept {}
int local_pads(LocalPad *out) noexcept
{
    for (int i = 0; i < kLocalPads; ++i)
        out[i] = LocalPad{};
    return 0;
}
void attach_pad(int, Guest *) noexcept {}
bool pad_leave(int) noexcept { return false; }
GuestSinks &seat_sinks(int, int) noexcept { return null_sinks; }
std::uint8_t *seat_buffer(int, std::size_t *cap) noexcept
{
    static std::uint8_t b[3][64 * 1024];
    static int at = 0;
    *cap = sizeof b[0];
    return b[at++ % 3];
}
bool video_showing() noexcept { return false; }
void present(const std::uint32_t *ui) noexcept { presented = const_cast<std::uint32_t *>(ui); }
void overlay(const std::uint32_t *, int, int) noexcept {}
void blip(Blip) noexcept {}
void music(bool, int) noexcept {}
void sounds(bool) noexcept {}
void power_tick() noexcept {}
const char *user_name() noexcept { return "Tester"; }
long read_file(const char *, void *, std::size_t) noexcept { return -1; }
bool write_file(const char *, const void *, std::size_t, unsigned) noexcept { return true; }
const char *data_dir() noexcept { return "/tmp"; }
const std::uint8_t *asset(const char *name, std::size_t *len) noexcept
{
    char p[512];
    std::snprintf(p, sizeof p, "%s/%s", assets_dir, name);
    return slurp(p, len);
}
int system_language() noexcept { return -1; }
void exit_app() noexcept { std::exit(0); }
GuestSinks &sinks() noexcept { return null_sinks; }
std::uint8_t *message_buffer(int which, std::size_t *cap) noexcept
{
    *cap = sizeof buf0;
    return which ? buf1 : buf0;
}
MediaStats media_stats() noexcept { return {}; }
} // namespace play::platform

int main(int argc, char **argv)
{
    if (argc < 3)
        return 2;
    assets_dir = argv[1];
    char p[512];
    std::size_t n = 0;
    std::snprintf(p, sizeof p, "%s/font.bin", argv[1]);
    std::uint8_t *font = slurp(p, &n);
    if (!font || !ui::font_load(font, n))
    {
        std::fprintf(stderr, "no font at %s\n", p);
        return 1;
    }
    ui::Image bg, logo;
    std::snprintf(p, sizeof p, "%s/ui-bg.rgba", argv[1]);
    if (std::uint8_t *d = slurp(p, &n))
        ui::image_from_rgba(d, n, bg);
    std::snprintf(p, sizeof p, "%s/logo.rgba", argv[1]);
    if (std::uint8_t *d = slurp(p, &n))
        ui::image_from_rgba(d, n, logo);
    static App app("13.0.0", bg, logo);
    // ui-shot ASSETS OUT [LANG]: every screen in that language
    if (argc > 3)
        app.set_language(argv[3]);
    static std::uint32_t ui_px[ui::kW * ui::kH], layer[ui::kW * ui::kH], out[ui::kW * ui::kH];
    // the screen as it is now (after fake(), and any presses since)
    auto snap = [&](const char *name) {
        bool show = true;
        int top = 0, bottom = 0;
        app.draw(ui_px, layer, 1000000, &show, &top, &bottom);
        if (show)
            std::memcpy(out, ui_px, sizeof out);
        else
        {
            // a stand-in picture with the overlay bands blended on it, as the console does
            for (int y = 0; y < ui::kH; ++y)
                for (int x = 0; x < ui::kW; ++x)
                {
                    std::uint32_t v = ui::rgb(static_cast<unsigned>(x * 255 / ui::kW), 90, static_cast<unsigned>(y * 255 / ui::kH));
                    if (y < top || y >= ui::kH - bottom)
                    {
                        const std::uint32_t o = layer[y * ui::kW + x];
                        const unsigned a = o >> 24;
                        auto ch = [&](int sh) {
                            return (((o >> sh) & 0xff) * a + ((v >> sh) & 0xff) * (255 - a)) / 255;
                        };
                        v = ui::rgb(ch(0), ch(8), ch(16));
                    }
                    out[y * ui::kW + x] = v;
                }
        }
        char path[512];
        std::snprintf(path, sizeof path, "%s/%s.bmp", argv[2], name);
        write_bmp(path, out);
        std::printf("%s\n", path);
    };
    auto shot = [&](const char *name, App::Screen s, const App::Fake &f) {
        app.fake(s, f);
        snap(name);
    };
    // A check that failed: said, and the run fails (make shots).
    auto fail = [](const char *what) {
        std::fprintf(stderr, "ui-shot: %s\n", what);
        return 1;
    };
    App::Fake f;
    f.on = true;
    shot("home", App::Screen::home, f);
    {
        // "N public rooms open now" under "Join a room" (the hub's list, once a minute)
        App::Fake o = f;
        o.rooms.open_now = 5;
        shot("home-rooms-open", App::Screen::home, o);
        o.rooms.open_now = 1;
        shot("home-rooms-open-one", App::Screen::home, o);
    }
    {
        // Back from hosting: on "Host from this PS5" again, not on "Join a room". (No
        // helper and no computer found here: Host opens the computer's list first.)
        std::uint64_t t = 1000000;
        app.fake(App::Screen::home, f);
        app.fake_press(proto::pad::kDown, t += 200000); // "Host from this PS5"
        const int host_row = app.fake_sel();
        app.fake_press(proto::pad::kCross, t += 200000);
        if (app.fake_screen() != App::Screen::pick && app.fake_screen() != App::Screen::host)
            return fail("Host from this PS5 did not open");
        app.fake_press(proto::pad::kCircle, t += 200000);
        if (app.fake_screen() != App::Screen::home || app.fake_sel() != host_row)
            return fail("back from hosting: not on Host from this PS5");
        snap("home-back-from-host");
    }
    // Easy join (docs/EASY_JOIN.md): a game open nearby, and the phone code.
    {
        App::Fake e = f;
        e.found = 1;
        e.answers[0].ip_be = 0x1456a8c0;
        std::snprintf(e.answers[0].info.name, sizeof e.answers[0].info.name, "Living room PC");
        e.answers[0].info.port = 19113;
        e.answers[0].info.together = 1;
        e.room.state = WaitingRoom::View::ready;
        std::snprintf(e.room.qr, sizeof e.room.qr, "%s",
                      "https://ps5upload.phantomptr.com/join/#ps5=QmC7v41CxdU7YX73vWnXjh&t=F3wc41E7TkEaYdwc&hub=hub.phantomptr.com"
                      "&k=BHuX3LwYrjvLs6Kk3gJ0c0SuhLz9tV7ka6Qe1-lO5pYw3nC9mXfKk8aT2bRq4uVyZx7wE1sDgH0jL5nPq9rStUv");
        // the console code (13.1.13)
        std::snprintf(e.room.code, sizeof e.room.code, "%s", "7KM29P");
        std::snprintf(e.room.code_show, sizeof e.room.code_show, "%s", "7KM-29P");
        shot("home-easy", App::Screen::home, e);
        e.room = WaitingRoom::View{};
        e.room.expired = true;
        shot("home-easy-off", App::Screen::home, e);
    }
    f.found = 1;
    f.answers[0].ip_be = 0x1456a8c0; // 192.168.86.20
    std::snprintf(f.answers[0].info.name, sizeof f.answers[0].info.name, "Living room PC");
    f.answers[0].info.port = 19113;
    shot("pick", App::Screen::pick, f);
    shot("way", App::Screen::way, f);
    shot("code", App::Screen::code, f);
    {
        App::Fake cw = f;
        cw.code_watch = true; // △: Watch only
        shot("code-watch", App::Screen::code, cw);
    }
    shot("address", App::Screen::address, f);
    f.guest.phase = GuestView::asking;
    std::snprintf(f.guest.engine, sizeof f.guest.engine, "192.168.86.20:19113");
    shot("asking", App::Screen::joining, f);
    f.guest.phase = GuestView::refused;
    std::snprintf(f.guest.why, sizeof f.guest.why, "not_playing");
    shot("refused", App::Screen::joining, f);
    // An internet invite through this home's PS5Upload that is too old for the bridge.
    f.guest.phase = GuestView::failed;
    std::snprintf(f.guest.why, sizeof f.guest.why, "bridge_old");
    std::snprintf(f.guest.bridge_at, sizeof f.guest.bridge_at, "192.168.86.31:19113");
    shot("failed-bridge", App::Screen::joining, f);
    f.guest.bridge_at[0] = 0;
    f.guest.phase = GuestView::joined;
    f.guest.player = 2;
    std::snprintf(f.guest.host, sizeof f.guest.host, "Sam's PC");
    shot("playing-wait", App::Screen::playing, f);
    f.picture = true;
    f.ps = 0.6f;
    shot("playing-hold", App::Screen::playing, f);
    f.ps = 0;
    f.guest.move_first = true;
    std::snprintf(f.guest.host_user, sizeof f.guest.host_user, "Sam");
    shot("playing-move", App::Screen::playing, f);
    // the way to the host (docs/ROUTES.md): just changed, then Poor
    f.guest.move_first = false;
    f.guest.route = 1;
    f.guest.tier = 3;
    f.guest.route_rtt_ms = 23;
    f.guest.route_changed_us = 900000;
    shot("playing-way", App::Screen::playing, f);
    f.guest.route = 0;
    f.guest.tier = 1;
    f.guest.route_rtt_ms = 120;
    f.guest.route_changed_us = 0;
    shot("playing-poor", App::Screen::playing, f);
    f.guest.route = -1;
    // Quick Play (13.1.12): the first time the PS5's picker is theirs, the big "To press PS" card;
    // after that the reminder with the buttons; a free guest to choose; waiting their turn; the
    // host's profile picked; the controller taken back; "Your controller here"
    {
        App::Fake q = f;
        std::snprintf(q.guest.pick, sizeof q.guest.pick, "picking");
        shot("playing-pick-card", App::Screen::playing, q);
        q.ps_card_done = true;
        shot("playing-pick-reminder", App::Screen::playing, q);
        std::snprintf(q.guest.free_guest, sizeof q.guest.free_guest, "Guest 2");
        shot("playing-pick-free-guest", App::Screen::playing, q);
        q.guest.free_guest[0] = 0;
        std::snprintf(q.guest.pick, sizeof q.guest.pick, "queued");
        q.guest.queue_pos = 2;
        shot("playing-queued", App::Screen::playing, q);
        std::snprintf(q.guest.pick, sizeof q.guest.pick, "host_pick");
        shot("playing-host-pick", App::Screen::playing, q);
        std::snprintf(q.guest.pick, sizeof q.guest.pick, "taken_back");
        shot("playing-taken-back", App::Screen::playing, q);
        q.guest.pick[0] = 0;
        q.pad_help = true;
        shot("playing-pad-help", App::Screen::playing, q);
        // 13.1.13: the PS5's picker may be up: the sheet and the big card give way, the top says
        // never the host's profile; a ✕ held back there; no name known
        App::Fake g = f;
        std::snprintf(g.guest.pick, sizeof g.guest.pick, "picking");
        g.guest.picker = true;
        g.pad_help = true;
        std::snprintf(g.guest.host_user, sizeof g.guest.host_user, "Yun");
        shot("playing-picker-guard", App::Screen::playing, g);
        g.guest.guard_blocked = g.guest.guard_on_host = true;
        shot("playing-picker-blocked", App::Screen::playing, g);
        g.guest.host_user[0] = 0;
        shot("playing-picker-blocked-plain", App::Screen::playing, g);
    }
    f.host.phase = CompanionView::pairing;
    std::snprintf(f.host.pair_display, sizeof f.host.pair_display, "PQR-STU");
    f.host.pair_left_s = 251;
    shot("host-pair", App::Screen::host, f);
    {
        // The helper's pass didn't pair: said as that, not as a pairing PS5Upload forgot.
        App::Fake g = f;
        g.host.phase = CompanionView::unpaired;
        std::snprintf(g.host.auth, sizeof g.host.auth, "grant_invalid");
        shot("host-grant-failed", App::Screen::host, g);
        // PS5Upload in a container (Docker): no code, only the helper pairs.
        g.host.auth[0] = 0;
        g.host.doc.address_hidden = true;
        shot("host-address-hidden", App::Screen::host, g);
    }
    f.host.phase = CompanionView::paired;
    CompanionDoc &d = f.host.doc;
    d.paired = d.playing = d.together_open = d.together_playing = d.has_invite = d.rp_paired = true;
    std::snprintf(d.engine_name, sizeof d.engine_name, "Living room PC");
    std::snprintf(d.codec, sizeof d.codec, "h265");
    d.bitrate_kbps = 15000;
    std::snprintf(d.code_display, sizeof d.code_display, "ABC-DEF");
    std::snprintf(d.url, sizeof d.url, "http://192.168.86.20:19113/join#i=0123456789abcdef0123456789abcdef");
    std::snprintf(d.works, sizeof d.works, "wifi");
    d.invite_left_s = 1700;
    d.n_asks = 1;
    std::snprintf(d.asks[0].name, sizeof d.asks[0].name, "Alex");
    std::snprintf(d.asks[0].client_kind, sizeof d.asks[0].client_kind, "ps5");
    d.n_guests = 1;
    d.guests[0].player = 2;
    d.guests[0].rtt_ms = 6;
    std::snprintf(d.guests[0].name, sizeof d.guests[0].name, "Jo");
    std::snprintf(d.guests[0].route, sizeof d.guests[0].route, "tailscale");
    std::snprintf(d.guests[0].tier, sizeof d.guests[0].tier, "good");
    std::snprintf(d.invites, sizeof d.invites, "anywhere");
    std::snprintf(d.keep_awake, sizeof d.keep_awake, "transfers");
    d.helper_present = 1;
    shot("host", App::Screen::host, f);
    f.helper_present = 1;
    f.rp.service_on = false;
    std::snprintf(f.pin.state, sizeof f.pin.state, "waiting");
    std::snprintf(f.pin.pin, sizeof f.pin.pin, "12345678");
    f.pin.seconds_left = 271;
    shot("host-helper", App::Screen::host, f);
    shot("settings", App::Screen::settings, f);
    {
        // Settings › Rooms hub (#1166): the official hub, two of one's own, one in use
        hubs::List hl;
        hl.add("Sam's hub", "https://play.example.com");
        hl.add("", "https://hub.friends.example:8443");
        hl.select(1);
        app.fake(App::Screen::hubs, f);
        app.fake_hubs(hl, 2);
        snap("hubs");
        // an invite for a room on a hub not in the list: asked first
        app.fake(App::Screen::home, f);
        app.fake_hubs(hubs::List{}, 0);
        invite::Invite inv;
        invite::add_link("https://play.other.example/join/#lobby=AAAAAAAAAAAAAAAAAAAAAh&hub=play.other.example&n=Sam", inv);
        app.fake_hub_ask(inv);
        snap("hub-ask");
    }

    // ---- Play Rooms (docs/ROOMS.md) ----
    App::Fake r;
    r.on = true;
    r.notice_accepted = 1;
    r.rooms_tab = 0; // the Public tab unless a shot says otherwise
    {
        // the Join list: a friend's room, a game nearby, public rooms
        RoomsNet::View &v = r.rooms;
        v.state = RoomsNet::State::ok;
        v.n_friends = 1;
        rooms::Card &fr = v.friends[0];
        std::snprintf(fr.room, sizeof fr.room, "lobbyF");
        std::snprintf(fr.name, sizeof fr.name, "Alex's room");
        std::snprintf(fr.host, sizeof fr.host, "Alex");
        std::snprintf(fr.tag, sizeof fr.tag, "77B0");
        std::snprintf(fr.game_title, sizeof fr.game_title, "ASTRO BOT");
        fr.in = 2, fr.max = 4, fr.proto = 2, fr.est_ms = 28, fr.cap_ps5app = true;
        fr.cap_viewers = true, fr.v_in = 0, fr.v_max = 2; // a seat or Watch
        const char *names[] = {"Couch chaos", "Sunday racers", "Late night co-op"};
        const char *hosts[] = {"Sam", "Kai", "Mo"};
        const char *games[] = {"It Takes Two", "Gran Turismo 7", "Split Fiction"};
        const int ins[] = {1, 4, 2}, maxes[] = {2, 4, 4}, ests[] = {70, 30, 110};
        for (int i = 0; i < 3; ++i)
        {
            rooms::Card &k = v.list.cards[v.list.n++];
            std::snprintf(k.room, sizeof k.room, "lobby%d", i);
            std::snprintf(k.name, sizeof k.name, "%s", names[i]);
            std::snprintf(k.host, sizeof k.host, "%s", hosts[i]);
            std::snprintf(k.tag, sizeof k.tag, "%s", i == 0 ? "4F2A" : i == 1 ? "9C11" : "1E3D");
            std::snprintf(k.game_title, sizeof k.game_title, "%s", games[i]);
            std::snprintf(k.lang, sizeof k.lang, "%s", i == 1 ? "de" : "en");
            k.in = ins[i], k.max = maxes[i], k.est_ms = ests[i], k.proto = 2, k.cap_ps5app = true, k.cap_preview = true;
            k.pw = i == 0;
            k.group = rooms::Group::pub;
            // viewers (13.0.8): the full room takes them, so ✕ watches there
            if (i == 1)
                k.cap_viewers = true, k.v_in = 1, k.v_max = 2;
            // the host's network and region, as the list says them
            k.net = i == 0 ? 'o' : i == 1 ? 'm' : 's';
            std::snprintf(k.region, sizeof k.region, "%s", i == 2 ? "na-east" : "eu-west");
        }
        // private and Friends rooms as locked cards: a lock, the game, players, time open
        {
            rooms::Locked &a = v.list.locked[v.list.n_locked++];
            std::snprintf(a.lid, sizeof a.lid, "AbCdEfGh12345678");
            std::snprintf(a.game_title, sizeof a.game_title, "Overcooked! All You Can Eat");
            std::snprintf(a.game_id, sizeof a.game_id, "PPSA01234");
            a.in = 3, a.max = 4, a.age_s = 25 * 60;
            rooms::Locked &b = v.list.locked[v.list.n_locked++];
            std::snprintf(b.lid, sizeof b.lid, "ZyXwVuTs98765432");
            b.in = 1, b.max = 2, b.age_s = 2 * 3600 + 5 * 60;
        }
        r.found = 1;
        r.answers[0].ip_be = 0x1456a8c0;
        std::snprintf(r.answers[0].info.name, sizeof r.answers[0].info.name, "Dad's PC");
        r.answers[0].info.port = 19113;
        r.answers[0].info.together = 1;
        // the focused card's details
        v.detail = RoomsNet::Detail::ok;
        std::snprintf(v.detail_key, sizeof v.detail_key, "lobbyF");
        rooms::Preview &p = v.preview;
        p.ok = true;
        std::snprintf(p.host, sizeof p.host, "Alex");
        std::snprintf(p.tag, sizeof p.tag, "77B0");
        std::snprintf(p.room_name, sizeof p.room_name, "Alex's room");
        std::snprintf(p.game_title, sizeof p.game_title, "ASTRO BOT");
        std::snprintf(p.res, sizeof p.res, "1080p");
        std::snprintf(p.codec, sizeof p.codec, "hevc");
        p.fps = 60, p.kbps = 15000, p.playing_min = 42, p.n_players = 2;
        std::snprintf(p.players[0].name, sizeof p.players[0].name, "Alex");
        p.players[0].seat = 1;
        std::snprintf(p.players[0].tier, sizeof p.players[0].tier, "excellent");
        std::snprintf(p.players[1].name, sizeof p.players[1].name, "Mia");
        p.players[1].seat = 2;
        std::snprintf(p.players[1].tier, sizeof p.players[1].tier, "good");
        v.measured_ms = 28;
    }
    shot("rooms", App::Screen::rooms, r);
    {
        // ↓ from the bar: the first room (a friend's, with its details beside it)
        std::uint64_t t = 1000000;
        app.fake(App::Screen::rooms, r);
        app.fake_press(proto::pad::kDown, t += 200000);
        char key[96];
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, "card|lobbyF") != 0)
            return fail("↓ from the bar: not on the first room");
        snap("rooms-card");
        // ↑ from the first room: back on the bar's button it left (Type an address)
        app.fake(App::Screen::rooms, r);
        app.fake_press(proto::pad::kRight, t += 200000);
        app.fake_press(proto::pad::kDown, t += 200000);
        app.fake_press(proto::pad::kUp, t += 200000);
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, "row4") != 0)
            return fail("↑ from the list: not back on Type an address");
        // The Public tab has no locked cards: the bar, a friend's room, a game nearby, 3 rooms.
        app.fake(App::Screen::rooms, r);
        for (int i = 0; i < 8; ++i)
            app.fake_press(proto::pad::kDown, t += 200000);
        app.fake_join_key(key, sizeof key);
        if (!std::strncmp(key, "locked|", 7))
            return fail("a locked card on the Public tab");
        // L1/R1 sort the list on show (no new list is asked for): the same rooms, another order
        app.fake(App::Screen::rooms, r);
        app.fake_press(proto::pad::kR1, t += 200000);
        snap("ps5-public-sorted");
        app.fake_press(proto::pad::kL1, t += 200000);
        // R2: the Private tab, the cursor on the bar; its locked cards in the hub's order
        app.fake(App::Screen::rooms, r);
        app.fake_press(proto::pad::kDown, t += 200000);
        app.fake_press(proto::pad::kR2, t += 200000);
        if (app.fake_sel() != 0)
            return fail("R2: the cursor is not on the bar of the Private tab");
        snap("ps5-tab-switch");
        app.fake_press(proto::pad::kDown, t += 200000);
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, "locked|AbCdEfGh12345678") != 0)
            return fail("the Private tab's first row under the bar is not the first locked card");
        // ✕ on a locked card: nothing, and no note over the list (the card says why)
        app.fake_press(proto::pad::kCross, t += 200000);
        if (app.fake_screen() != App::Screen::rooms)
            return fail("✕ on a locked card left the Join list");
        if (app.fake_note()[0])
            return fail("✕ on a locked card put a note over the list (the card says why)");
        // △, L1, R1 do nothing on the Private tab (no filters, no sorts)
        app.fake_press(proto::pad::kTriangle, t += 200000);
        if (app.fake_screen() != App::Screen::rooms)
            return fail("△ opened the filters on the Private tab");
        snap("ps5-private");
        snap("rooms-locked");
        // The list read again by itself with a locked card more on top: the cursor stays on its card.
        RoomsNet::View again = r.rooms;
        for (int i = again.list.n_locked; i > 0; --i)
            again.list.locked[i] = again.list.locked[i - 1];
        ++again.list.n_locked;
        std::snprintf(again.list.locked[0].lid, sizeof again.list.locked[0].lid, "NewNewNewNew1234");
        app.fake_rooms(again);
        app.fake_press(proto::pad::kDown, t += 200000); // to the next locked card
        app.fake_press(proto::pad::kUp, t += 200000);   // and back
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, "locked|AbCdEfGh12345678") != 0)
            return fail("a refresh moved the cursor off its card");
        // Leaving the list and opening it again: the tab it was on, back on that card.
        app.fake_press(proto::pad::kCircle, t += 200000);
        if (app.fake_screen() != App::Screen::home)
            return fail("○ on the Join list did not go Home");
        app.fake_open_rooms();
        snap("rooms-reopened");
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, "locked|AbCdEfGh12345678") != 0)
            return fail("opening Join again: not back on the card it was on, on the Private tab");
        // L2: back to Public
        app.fake_press(proto::pad::kL2, t += 200000);
        app.fake_press(proto::pad::kDown, t += 200000);
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, "card|lobbyF") != 0)
            return fail("L2: not back on the Public tab");
    }
    {
        // A refresh on the Public tab keeps the cursor on its card while a room is added on top.
        std::uint64_t t = 1000000;
        char key[96];
        app.fake(App::Screen::rooms, r);
        for (int i = 0; i < 4; ++i)
            app.fake_press(proto::pad::kDown, t += 200000);
        char was[96];
        app.fake_join_key(was, sizeof was);
        RoomsNet::View again = r.rooms;
        for (int i = again.list.n; i > 0; --i)
            again.list.cards[i] = again.list.cards[i - 1];
        ++again.list.n;
        std::snprintf(again.list.cards[0].room, sizeof again.list.cards[0].room, "lobbyNEW");
        std::snprintf(again.list.cards[0].name, sizeof again.list.cards[0].name, "Fresh room");
        again.list.cards[0].est_ms = 5; // best for you: on top
        app.fake_rooms(again);
        app.fake_press(proto::pad::kDown, t += 200000);
        app.fake_press(proto::pad::kUp, t += 200000);
        app.fake_join_key(key, sizeof key);
        if (std::strcmp(key, was) != 0)
            return fail("a refresh moved the cursor off its public card");
    }
    {
        // No public rooms: the empty state says so, and that the list updates by itself
        App::Fake e = r;
        e.rooms.list = rooms::List{};
        e.rooms.n_friends = 0;
        e.found = 0;
        shot("rooms-empty", App::Screen::rooms, e);
        snap("ps5-public-empty");
        // ... with a filter on: the filters hide rooms, △ changes them, "Filters on (2)" up top
        e.filter_watch = true;
        App::Fake ef = e;
        app.fake(App::Screen::rooms, ef);
        snap("ps5-public-empty-filtered");
        // the Private tab with nothing on it
        App::Fake pe = e;
        pe.filter_watch = false;
        pe.rooms_tab = 1;
        shot("ps5-private-empty", App::Screen::rooms, pe);
        // the Private tab while a hub from before the tabs sends public rooms too: left out, and
        // the line counts the locked cards there are
        App::Fake po = r;
        po.rooms_tab = 1;
        po.rooms.list.priv_rooms = 37;
        po.rooms.list.priv_players = 91;
        shot("ps5-private-totals", App::Screen::rooms, po);
    }
    shot("rooms-details", App::Screen::details, r);
    shot("rooms-filter", App::Screen::filter, r);
    {
        // the filter sheet on Close to you: what it means beside it
        std::uint64_t t = 1000000;
        app.fake(App::Screen::filter, r);
        for (int i = 0; i < 3; ++i)
            app.fake_press(proto::pad::kDown, t += 200000);
        snap("rooms-filter-close");
    }
    {
        App::Fake fw = r;
        fw.filter_watch = true;
        shot("rooms-filter-watch", App::Screen::filter, fw);
        shot("rooms-can-watch", App::Screen::rooms, fw);
        snap("ps5-public-filters-on");
        // no PS5Upload on this network: rooms over the internet need one at home
        App::Fake nh = r;
        nh.found = 0;
        shot("rooms-no-home", App::Screen::rooms, nh);
    }
    {
        // Back from Filter: the cursor is on the room it was on (the third public room), not on the
        // first card
        app.fake(App::Screen::rooms, r);
        snap("rooms-before-filter");
        std::uint64_t t = 1000000;
        for (int i = 0; i < 5; ++i)
            app.fake_press(proto::pad::kDown, t += 200000);
        char was[96], now[96];
        app.fake_join_key(was, sizeof was);
        app.fake_press(proto::pad::kTriangle, t += 200000);
        app.fake_press(proto::pad::kCircle, t += 200000);
        app.fake_join_key(now, sizeof now);
        if (app.fake_screen() != App::Screen::rooms || std::strcmp(was, now) != 0 || std::strncmp(was, "card|lobby", 10) != 0)
            return fail("back from Filter: not on the room it was on");
        snap("rooms-back-from-filter");
        // Back from "Enter a code" (the code keyboard): on "Enter a code" again,
        // never on the first public room, where ✕ asks a stranger to join.
        app.fake(App::Screen::rooms, r);
        app.fake_press(proto::pad::kDown, t += 200000); // the first room
        app.fake_press(proto::pad::kUp, t += 200000);   // the bar: "Enter a code"
        const int code_row = app.fake_sel();
        if (code_row != 0)
            return fail("↑ from the first room: not on Enter a code");
        app.fake_press(proto::pad::kCross, t += 200000);
        // (straight to the code keyboard since 13.1.10: the hub finds the room from any network)
        if (app.fake_screen() != App::Screen::code)
            return fail("Enter a code did not open the code keyboard");
        app.fake_press(proto::pad::kCircle, t += 200000);
        if (app.fake_screen() != App::Screen::rooms || app.fake_sel() != code_row)
            return fail("back from Enter a code: not on Enter a code");
        snap("rooms-back-from-code");
    }
    {
        App::Fake e = r;
        e.rooms = RoomsNet::View{};
        e.rooms.state = RoomsNet::State::unreachable;
        e.found = 0;
        shot("rooms-offline", App::Screen::rooms, e);
    }
    app.fake_keyboard("Password for Couch chaos", "hunt", true);
    shot("keyboard", App::Screen::keyboard, r);
    r.notice_accepted = 0;
    shot("notice", App::Screen::notice, r);
    r.notice_accepted = 1;
    shot("thanks", App::Screen::thanks, r);
    app.fake_page(1, 0);
    shot("welcome", App::Screen::welcome, r);
    shot("help", App::Screen::help, r);
    shot("terms", App::Screen::terms, r);
    // joining a room: a name already there, a wrong password, the real round trip while asking
    r.guest = GuestView{};
    r.guest.phase = GuestView::name_taken;
    std::snprintf(r.guest.suggest, sizeof r.guest.suggest, "Tester (2)");
    shot("name-taken", App::Screen::joining, r);
    r.guest.phase = GuestView::refused;
    std::snprintf(r.guest.why, sizeof r.guest.why, "password");
    r.guest.tries_left = 4;
    shot("wrong-password", App::Screen::joining, r);
    r.guest.phase = GuestView::asking;
    r.guest.route_rtt_ms = 31;
    r.guest.tier = 3;
    shot("asking-ping", App::Screen::joining, r);
    // many controllers on this PS5: one asking, one playing, one still to hold ✕
    app.fake_seat(1001, "Mia", 2, 3);
    app.fake_seat(1002, "Dad", 0, 0);
    app.fake_seat(1003, "Kai", 3, 4);
    shot("asking-seats", App::Screen::joining, r);
    // in game: chat lines over the picture, the Room menu
    r.guest = GuestView{};
    r.guest.phase = GuestView::joined;
    r.picture = true;
    rooms::RoomState &rs = r.guest.room;
    rs.known = true;
    std::snprintf(rs.name, sizeof rs.name, "Couch chaos");
    std::snprintf(rs.chat, sizeof rs.chat, "text");
    std::snprintf(rs.voice, sizeof rs.voice, "ptt");
    rs.you_rtt = 31, rs.link_rtt = 2;
    std::snprintf(rs.you_tier, sizeof rs.you_tier, "good");
    std::snprintf(rs.link_tier, sizeof rs.link_tier, "excellent");
    rs.n_players = 3;
    std::snprintf(rs.players[0].name, sizeof rs.players[0].name, "Sam");
    rs.players[0].id = 1, rs.players[0].speaking = true;
    std::snprintf(rs.players[1].name, sizeof rs.players[1].name, "Tester");
    rs.players[1].id = 2, rs.players[1].you = true;
    std::snprintf(rs.players[2].name, sizeof rs.players[2].name, "Mia");
    rs.players[2].id = 3;
    r.guest.chat_unread = 2;
    r.chat.add("Mia", 2, "", 990000, false);
    r.chat.add("Sam", 0, "nice jump! see you at example.com", 995000, false);
    r.mic_on = true;
    shot("playing-chat", App::Screen::playing, r);
    r.overlay = true;
    shot("playing-room-menu", App::Screen::playing, r);
    r.overlay = false;
    // chat over the game (TOUCHPAD + △), and the host's Chat on the TV
    r.chat_open = true;
    shot("playing-chat-open", App::Screen::playing, r);
    r.chat_open = false;
    shot("host-chat", App::Screen::host_chat, r);
    // the host's ready check: the banner over the game, then "I'm ready" first in the Room menu
    rs.ready_left_s = 24, rs.ready_asked = true, rs.ready_rev = 1;
    shot("playing-ready", App::Screen::playing, r);
    r.overlay = true;
    shot("playing-ready-menu", App::Screen::playing, r);
    r.overlay = false;
    rs.ready_left_s = -1, rs.ready_asked = false;
    r.mic_on = false;
    // watching (13.0.8): the picture with a small "Watching" label, the Room menu with who
    // watches, a picture paused to keep the game smooth, and the note when the host gives a seat
    {
        App::Fake w = r;
        w.guest.role.known = true;
        w.guest.role.role = role::Role::viewer;
        w.guest.player = 0;
        w.guest.room.players[1].you = false;
        w.guest.room.n_viewers = 2;
        w.guest.room.viewers_max = 2;
        std::snprintf(w.guest.room.viewers[0].name, sizeof w.guest.room.viewers[0].name, "Tester");
        w.guest.room.viewers[0].you = true;
        std::snprintf(w.guest.room.viewers[1].name, sizeof w.guest.room.viewers[1].name, "Kai");
        shot("watching", App::Screen::playing, w);
        w.overlay = true;
        shot("watching-room-menu", App::Screen::playing, w);
        w.overlay = false;
        // Ask for a seat (13.0.10): in the Room menu while watching, then "Ask again in N s"
        w.guest.engine_viewers = true;
        w.guest.room.size = 4;
        w.overlay = true;
        shot("watching-ask-seat", App::Screen::playing, w);
        role::seat_answer(w.guest.seat, false, 0, "not_now", 25, net::now_us());
        shot("watching-ask-again", App::Screen::playing, w);
        w.guest.seat = role::SeatAsk{};
        w.guest.room.size = 2; // every seat taken
        shot("watching-no-seat", App::Screen::playing, w);
        w.overlay = false;
        w.guest.room.size = 0;
        w.picture = false;
        w.guest.role.paused = true;
        std::snprintf(w.guest.role.why, sizeof w.guest.role.why, "players");
        shot("watching-paused", App::Screen::playing, w);
    }
    // the host's My room: a public room, an ask from Rooms with the password right, two players
    App::Fake h = f;
    h.helper_present = 1;
    h.pin = helper::Pin{};
    CompanionDoc &hd = h.host.doc;
    hd.room.known = true;
    std::snprintf(hd.room.name, sizeof hd.room.name, "Sam's room");
    std::snprintf(hd.room.vis, sizeof hd.room.vis, "public");
    std::snprintf(hd.room.chat, sizeof hd.room.chat, "quick");
    std::snprintf(hd.room.voice, sizeof hd.room.voice, "ptt");
    std::snprintf(hd.room.listed, sizeof hd.room.listed, "listed");
    std::snprintf(hd.room.game, sizeof hd.room.game, "ASTRO BOT");
    std::snprintf(hd.room.link_tier, sizeof hd.room.link_tier, "excellent");
    hd.room.link_rtt = 2;
    hd.room.size = 4;
    hd.room.password = true;
    std::snprintf(hd.asks[0].name, sizeof hd.asks[0].name, "Jo");
    std::snprintf(hd.asks[0].via, sizeof hd.asks[0].via, "rooms");
    std::snprintf(hd.asks[0].tag, sizeof hd.asks[0].tag, "9C11");
    hd.asks[0].password_ok = 1;
    hd.asks[0].rtt_hint = 70;
    hd.n_guests = 2;
    hd.guests[0].id = 3;
    hd.guests[1] = hd.guests[0];
    hd.guests[1].id = 4;
    hd.guests[1].player = 3;
    hd.guests[1].rtt_ms = 74;
    std::snprintf(hd.guests[1].name, sizeof hd.guests[1].name, "Lee");
    std::snprintf(hd.guests[1].tag, sizeof hd.guests[1].tag, "4F2A");
    std::snprintf(hd.guests[1].tier, sizeof hd.guests[1].tier, "playable");
    std::snprintf(hd.guests[1].route, sizeof hd.guests[1].route, "internet");
    hd.guests[1].from_rooms = true;
    shot("host-room", App::Screen::host, h);
    // an ask from the host's own device ("It's me") and a ready check running
    {
        App::Fake m = h;
        CompanionDoc &md = m.host.doc;
        md.n_asks = 1;
        md.asks[0] = CompanionDoc::Ask{};
        md.asks[0].id = 9;
        std::snprintf(md.asks[0].name, sizeof md.asks[0].name, "Sam");
        md.asks[0].own = true;
        md.room.ready_left_s = 18, md.room.ready_asked = 2, md.room.ready_n = 1;
        md.guests[1].ready = true;
        shot("host-room-me-ready", App::Screen::host, m);
        // Lee's menu: mutes, Give Player 1 (a friend on the stream's controller is on), Player 4
        m.host.doc.stream_seat = true;
        m.host.doc.guests[1].from_rooms = false;
        app.fake(App::Screen::menu, m);
        app.fake_player_menu(4);
        shot("host-player-menu", App::Screen::menu, m);
    }
    // "Choose a user" (13.1.11): Lee waits for a PS5 user; one in use, one signed out
    {
        App::Fake m = h;
        CompanionDoc &md = m.host.doc;
        md.assign_known = true;
        md.host_user = 0x1000;
        const struct
        {
            std::uint32_t id;
            const char *name;
            bool in;
        } us[] = {{0x1000, "Me", true}, {0x2000, "User2", true}, {0x3000, "Cy", true}, {0x4000, "Dee", false}};
        md.n_users = 4;
        for (int i = 0; i < 4; ++i)
        {
            md.users[i].id = us[i].id;
            std::snprintf(md.users[i].name, sizeof md.users[i].name, "%s", us[i].name);
            md.users[i].signed_in = us[i].in;
        }
        md.guests[0].user = 0x2000;
        std::snprintf(md.guests[0].user_name, sizeof md.guests[0].user_name, "User2");
        // Quick Play (13.1.12): Lee chooses on the PS5's picker, then plays as a Quick Play guest,
        // then picked the host's profile 3 times (controller off, the host's own may need fixing)
        std::snprintf(md.guests[0].pick, sizeof md.guests[0].pick, "user");
        std::snprintf(md.guests[1].pick, sizeof md.guests[1].pick, "picking");
        shot("host-room-picking", App::Screen::host, m);
        std::snprintf(md.guests[1].pick, sizeof md.guests[1].pick, "playing");
        md.guests[1].picked_quick = true;
        shot("host-room-quick-play", App::Screen::host, m);
        std::snprintf(md.guests[1].pick, sizeof md.guests[1].pick, "stopped");
        md.guests[1].host_picks = 3;
        md.host_fix = true;
        std::snprintf(md.host_fix_user, sizeof md.host_fix_user, "Sam");
        shot("host-room-controller-off", App::Screen::host, m);
        app.fake(App::Screen::menu, m);
        app.fake_player_menu(4);
        shot("host-player-menu-pad", App::Screen::menu, m);
        md.host_fix = false;
        std::snprintf(md.guests[1].pick, sizeof md.guests[1].pick, "picking");
        app.fake(App::Screen::assign, m);
        app.fake_assign(4);
        shot("host-assign", App::Screen::assign, m);
    }
    // viewers on the host's TV: an ask to watch, who watches apart from the players, a viewer's menu
    {
        App::Fake m = h;
        CompanionDoc &md = m.host.doc;
        md.asks[0].viewer = true;
        md.viewers_max = 2;
        md.n_viewers = 2;
        md.viewers[0].id = 11;
        std::snprintf(md.viewers[0].name, sizeof md.viewers[0].name, "Kai");
        std::snprintf(md.viewers[0].state, sizeof md.viewers[0].state, "watching");
        md.viewers[0].rtt_ms = 40;
        md.viewers[0].can_play = true;
        md.viewers[0].talk = true;
        md.viewers[1].id = 12;
        std::snprintf(md.viewers[1].name, sizeof md.viewers[1].name, "Ana");
        std::snprintf(md.viewers[1].state, sizeof md.viewers[1].state, "paused");
        md.viewers[1].paused = true;
        std::snprintf(md.viewers[1].pause, sizeof md.viewers[1].pause, "players");
        shot("host-room-viewers", App::Screen::host, m);
        app.fake(App::Screen::menu, m);
        app.fake_viewer_menu(11);
        shot("host-viewer-menu", App::Screen::menu, m);
    }
    app.fake_page(0, 2);
    shot("host-this-ps5", App::Screen::host, h);
    app.fake_page(0, 0);
    app.fake(App::Screen::host, h);
    app.fake_confirm_close();
    shot("host-close", App::Screen::confirm, h);

    // Host a room from the couch (13.0.10): My room with nothing streaming, then the wizard.
    {
        App::Fake k = h;
        CompanionDoc &kd = k.host.doc;
        kd.playing = kd.together_open = kd.together_playing = kd.has_invite = false;
        kd.n_guests = kd.n_asks = kd.n_viewers = 0;
        kd.can_host = true;
        kd.viewers_max = 0;
        kd.max_players = 1;
        kd.n_rp_users = 2;
        std::snprintf(kd.rp_users[0].name, sizeof kd.rp_users[0].name, "Tester");
        kd.rp_users[0].chosen = true;
        std::snprintf(kd.rp_users[1].name, sizeof kd.rp_users[1].name, "Couch Guest");
        kd.stream_user[0] = 0;
        std::snprintf(kd.console_owner, sizeof kd.console_owner, "Tester");
        shot("host-idle-can-host", App::Screen::host, k);
        // the user on the couch is the one Remote Play would sign in: said, with another to pick
        host_start::Plan p;
        p.vis = 0;
        p.players = 2;
        p.viewers = 2;
        app.fake_host_start(p, 4, false);
        shot("host-start", App::Screen::host_start, k);
        // another user picked, and the start on its way
        std::snprintf(p.user, sizeof p.user, "Couch Guest");
        p.pw = 1;
        std::snprintf(p.password, sizeof p.password, "hunter22");
        app.fake_host_start(p, 5, true);
        std::snprintf(k.host.hosting.stage, sizeof k.host.hosting.stage, "starting");
        shot("host-start-starting", App::Screen::host_start, k);
        // refused: invites only work at home, and the room was for friends
        std::snprintf(k.host.hosting.stage, sizeof k.host.hosting.stage, "failed");
        std::snprintf(k.host.hosting.error, sizeof k.host.hosting.error, "public_needs_anywhere");
        shot("host-start-failed", App::Screen::host_start, k);
        // only one paired user, and it is the one on the couch
        kd.n_rp_users = 1;
        k.host.hosting = CompanionView::Hosting{};
        p = host_start::Plan{};
        app.fake_host_start(p, 0, true);
        shot("host-start-same-user", App::Screen::host_start, k);
    }
    return 0;
}
