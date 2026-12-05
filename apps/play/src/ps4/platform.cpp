// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): platform.hpp for the PS4. Written (not run on a
// PS4 yet): the screen (display.cpp, sceVideoOut), the game picture (video.cpp, libSceVideodec2
// H.264), sound (sound.cpp, sceAudioOut: the game's Opus, menu music, button sounds), the
// controller for the menus (pad.cpp, scePad), the signed-in user and the system language. Stubbed
// (each logs once and does nothing): the microphone and room voice, streaming the pad to a host,
// rumble and light, more controllers.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/app.hpp"
#include "../app/log.hpp"
#include "../app/platform.hpp"
#include "../core/files.hpp"
#include "../net/net.hpp"
#include "../ui/canvas.hpp"
#include "sys4.hpp"

#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

using namespace play;

namespace
{
constexpr const char *kDir = "/data/ps5upload-play";
constexpr std::size_t kMsgCap = 4u << 20; // the PS4 has 5 GiB for apps; the PS5's 8 MiB halved

// Logs the first call of each stubbed part only.
#define STUB_ONCE(what)                                                                                      \
    do                                                                                                       \
    {                                                                                                        \
        static bool said;                                                                                    \
        if (!said)                                                                                           \
            said = true, log("ps4 stub: %s", what);                                                          \
    } while (0)

// The game's picture and sound, as the PS5's main.cpp Sinks.
class Sinks final : public GuestSinks
{
  public:
    void begin(bool hevc) override
    {
        ps4::video::begin(hevc);
        ps4::sound::stream_begin();
    }
    void end() override
    {
        ps4::video::end();
        ps4::sound::stream_end();
    }
    void video_header(const std::uint8_t *d, std::size_t n) override { ps4::video::header(d, n); }
    void video(const std::uint8_t *d, std::size_t n, std::uint64_t) override { ps4::video::access_unit(d, n); }
    void audio_header(const std::uint8_t *d, std::size_t n) override { ps4::sound::stream_header(d, n); }
    void audio(std::uint16_t index, const std::uint8_t *d, std::size_t n) override
    {
        ps4::sound::stream_packet(index, d, n);
    }
    void rumble(std::uint8_t, std::uint8_t) override { STUB_ONCE("rumble"); }
    void light(std::uint8_t, std::uint8_t, std::uint8_t) override { STUB_ONCE("light"); }
    bool wants_keyframe() override { return ps4::video::wants_keyframe(); }
    void stats(char *out, std::size_t cap) override
    {
        const auto v = ps4::video::stats();
        const auto s = ps4::sound::stats();
        std::snprintf(out, cap,
                      "\"frames\":%u,\"dropped\":%u,\"late\":%u,\"decode_ms\":%.1f,\"key_waits\":%u,"
                      "\"decoder\":\"native\",\"codec\":\"%s\",\"snd\":\"native\",\"snd_decoded\":%u,"
                      "\"snd_concealed\":%u,\"snd_underruns\":%u,\"snd_dropped\":%u",
                      v.shown, v.dropped, v.skipped, static_cast<double>(v.decode_ms), v.key_waits,
                      v.hevc_refused ? "hevc.refused" : "h264", s.decoded, s.concealed + s.recovered, s.underruns,
                      s.dropped);
    }
};
Sinks sinks_instance;

// Another controller's seat: not on the PS4 yet (local_pads reports none).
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
    void stats(char *out, std::size_t cap) override { std::snprintf(out, cap, "\"frames\":0,\"decoder\":\"none\""); }
};
NullSinks null_sinks;
std::uint8_t *msg_buf[2];
std::int32_t user_id = -1;
char user_name_buf[32];

std::uint8_t *load_asset(const char *path, std::size_t *len) noexcept
{
    *len = 0;
    const int fd = open(path, O_RDONLY);
    if (fd < 0)
        return nullptr;
    struct stat st{};
    if (fstat(fd, &st) != 0 || st.st_size <= 0)
    {
        close(fd);
        return nullptr;
    }
    auto *d = static_cast<std::uint8_t *>(std::malloc(static_cast<std::size_t>(st.st_size)));
    std::size_t got = 0;
    while (d && got < static_cast<std::size_t>(st.st_size))
    {
        const long r = read(fd, d + got, static_cast<std::size_t>(st.st_size) - got);
        if (r <= 0)
            break;
        got += static_cast<std::size_t>(r);
    }
    close(fd);
    *len = got;
    return d;
}
} // namespace

namespace play::platform
{
Input input() noexcept
{
    const ps4::pad::State s = ps4::pad::take();
    Input in;
    in.held = s.held;
    in.pressed = s.pressed;
    in.in_front = s.in_front;
    return in;
}
void stream_pad(Guest *) noexcept { STUB_ONCE("stream_pad"); }
Chords chords() noexcept { return {}; }
Chords chords_peek() noexcept { return {}; }
void pad_to_menu(bool) noexcept {}
void ptt_on_create(bool) noexcept {}
void voice_allow(const voice::Allow &) noexcept {}
MicState mic_state() noexcept { return {}; }
void voice_volume(int, int, bool) noexcept {}
void voice_duck(int) noexcept {}
std::uint32_t voice_speaking() noexcept { return 0; }
int local_pads(LocalPad *out) noexcept
{
    for (int i = 0; i < kLocalPads; ++i)
        out[i] = LocalPad{};
    return 0;
}
void attach_pad(int, Guest *) noexcept {}
bool pad_leave(int) noexcept { return false; }
GuestSinks &seat_sinks(int, int) noexcept { return null_sinks; }
std::uint8_t *seat_buffer(int place, std::size_t *cap) noexcept
{
    static std::uint8_t b[3][64 * 1024];
    *cap = sizeof b[0];
    return b[(place < 0 ? 0 : place) % 3];
}
bool video_showing() noexcept
{
    // Short stalls keep the last picture up; after this long the app says it is waiting.
    return ps4::display::since_video_us() < 1500000;
}
void present(const std::uint32_t *ui) noexcept { ps4::display::present(ui); }
void overlay(const std::uint32_t *layer, int top, int bottom) noexcept { ps4::display::set_overlay(layer, top, bottom); }
void blip(Blip b) noexcept { ps4::sound::blip(static_cast<int>(b)); }
void music(bool on, int volume) noexcept { ps4::sound::music(on, volume); }
void sounds(bool on) noexcept { ps4::sound::sounds(on); }
void power_tick() noexcept {}
const char *user_name() noexcept { return user_name_buf; }
long read_file(const char *path, void *buf, std::size_t cap) noexcept
{
    const int fd = open(path, O_RDONLY);
    if (fd < 0)
        return -1;
    const long n = read(fd, buf, cap);
    close(fd);
    return n;
}
bool write_file(const char *path, const void *data, std::size_t len, unsigned mode) noexcept
{
    return files::write_atomic(path, data, len, mode);
}
const char *data_dir() noexcept { return kDir; }
const std::uint8_t *asset(const char *name, std::size_t *len) noexcept
{
    char path[160];
    std::snprintf(path, sizeof path, "/app0/assets/%s", name);
    return load_asset(path, len);
}
int system_language() noexcept
{
    int v = -1;
    return sceSystemServiceParamGetInt(1 /* SCE_SYSTEM_SERVICE_PARAM_ID_LANG */, &v) == 0 ? v : -1;
}
void exit_app() noexcept
{
    log("app: exit");
    sceSystemServiceLoadExec("exit", nullptr);
    for (;;)
        sceKernelUsleep(1000000);
}
GuestSinks &sinks() noexcept { return sinks_instance; }
std::uint8_t *message_buffer(int which, std::size_t *cap) noexcept
{
    *cap = kMsgCap;
    return msg_buf[which ? 1 : 0];
}
MediaStats media_stats() noexcept
{
    const auto v = ps4::video::stats();
    const auto s = ps4::sound::stats();
    MediaStats m;
    m.shown = v.shown;
    m.decoded = v.decoded;
    m.dropped = v.dropped;
    m.decode_errors = v.errors;
    m.decode_ms = v.decode_ms;
    m.snd_played = s.decoded;
    m.snd_concealed = s.concealed + s.recovered;
    m.snd_underruns = s.underruns;
    return m;
}
} // namespace play::platform

int main()
{
    mkdir(kDir, 0777);
    char path[160];
    std::snprintf(path, sizeof path, "%s/log.txt", kDir);
    log_open(path);
    log("==== PS5Upload Play %s (PS4 spike, pid %d)", PLAY_VERSION, getpid());
    // The decoder library and its compute queue first, as on the PS5.
    if (!ps4::video::init())
        log("video: the decoder did not start; joining shows no picture");
    msg_buf[0] = static_cast<std::uint8_t *>(std::malloc(kMsgCap));
    msg_buf[1] = static_cast<std::uint8_t *>(std::malloc(kMsgCap));
    auto *ui_px = static_cast<std::uint32_t *>(std::malloc(ui::kW * ui::kH * 4));
    auto *layer = static_cast<std::uint32_t *>(std::malloc(ui::kW * ui::kH * 4));
    if (!ui_px || !layer || !msg_buf[0] || !msg_buf[1])
        platform::exit_app();
    std::size_t n = 0;
    if (std::uint8_t *font = load_asset("/app0/assets/font.bin", &n); !font || !ui::font_load(font, n))
        log("font: missing or unreadable");
    ui::Image bg, logo;
    if (std::uint8_t *d = load_asset("/app0/assets/ui-bg.rgba", &n))
        ui::image_from_rgba(d, n, bg);
    if (std::uint8_t *d = load_asset("/app0/assets/logo.rgba", &n))
        ui::image_from_rgba(d, n, logo);
    sceUserServiceInitialize(nullptr);
    sceUserServiceGetInitialUser(&user_id);
    if (sceUserServiceGetUserName(user_id, user_name_buf, sizeof user_name_buf) != 0)
        user_name_buf[0] = 0;
    log("user: %#x", user_id);
    if (!ps4::display::open())
        log("display: did not open; nothing will show");
    ps4::pad::open(user_id);
    std::size_t music_len = 0;
    std::uint8_t *music = load_asset("/app0/assets/music.pcm", &music_len);
    ps4::sound::init(music, music_len);
    net::init();
    static App app(PLAY_VERSION, bg, logo);
    app.load_settings();
    app.frame(net::now_us(), ui_px, layer);
    log("splash: hide %#x", sceSystemServiceHideSplashScreen());
    std::uint64_t next_report = 0;
    for (;;)
    {
        const std::uint64_t now = net::now_us();
        app.frame(now, ui_px, layer);
        if (now >= next_report)
        {
            next_report = now + 10000000;
            const auto v = ps4::video::stats();
            const auto s = ps4::sound::stats();
            const auto d = ps4::display::stats();
            if (v.decoded || s.decoded)
                log("stats: pictures decoded %u shown %u skipped %u dropped %u errors %u key waits %u, decode %.2f ms, "
                    "convert %.2f ms, flips %u (waits %u), gaps over 25 ms %u, worst %.1f ms; sound decoded %u "
                    "concealed %u recovered %u underruns %u dropped %u late %u",
                    v.decoded, v.shown, v.skipped, v.dropped, v.errors, v.key_waits, static_cast<double>(v.decode_ms),
                    static_cast<double>(d.convert_ms), d.flips, d.waits, d.slow, static_cast<double>(d.worst_ms),
                    s.decoded, s.concealed, s.recovered, s.underruns, s.dropped, s.late);
        }
        sceKernelUsleep(8000);
    }
}
