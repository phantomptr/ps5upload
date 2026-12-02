// PS5Upload Play - PS4 feasibility spike (docs/PS4_SPIKE.md): platform.hpp for the PS4. Real:
// the screen (display.cpp, sceVideoOut), the controller for the menus (pad.cpp, scePad), the
// signed-in user and the system language. Stubbed (each logs once and does nothing): the game
// picture (no H.264 decoder yet), sound, the microphone and room voice, streaming the pad to a
// host, more controllers.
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

class NullSinks final : public GuestSinks
{
  public:
    void begin(bool) override { STUB_ONCE("video/audio begin"); }
    void end() override {}
    void video_header(const std::uint8_t *, std::size_t) override {}
    void video(const std::uint8_t *, std::size_t, std::uint64_t) override { STUB_ONCE("video (no decoder)"); }
    void audio_header(const std::uint8_t *, std::size_t) override {}
    void audio(std::uint16_t, const std::uint8_t *, std::size_t) override { STUB_ONCE("audio (no output)"); }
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
bool video_showing() noexcept { return false; }
void present(const std::uint32_t *ui) noexcept { ps4::display::present(ui); }
void overlay(const std::uint32_t *, int, int) noexcept {}
void blip(Blip) noexcept { STUB_ONCE("blip (no audio out)"); }
void music(bool, int) noexcept {}
void sounds(bool) noexcept {}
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
GuestSinks &sinks() noexcept { return null_sinks; }
std::uint8_t *message_buffer(int which, std::size_t *cap) noexcept
{
    *cap = kMsgCap;
    return msg_buf[which ? 1 : 0];
}
MediaStats media_stats() noexcept { return {}; }
} // namespace play::platform

int main()
{
    mkdir(kDir, 0777);
    char path[160];
    std::snprintf(path, sizeof path, "%s/log.txt", kDir);
    log_open(path);
    log("==== PS5Upload Play %s (PS4 spike, pid %d)", PLAY_VERSION, getpid());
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
    net::init();
    static App app(PLAY_VERSION, bg, logo);
    app.load_settings();
    app.frame(net::now_us(), ui_px, layer);
    log("splash: hide %#x", sceSystemServiceHideSplashScreen());
    for (;;)
    {
        app.frame(net::now_us(), ui_px, layer);
        sceKernelUsleep(16000);
    }
}
