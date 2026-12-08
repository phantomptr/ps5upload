// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): platform.hpp for the PS4. Written (not run on a
// PS4 yet): the screen (display.cpp, sceVideoOut), the game picture (video.cpp, libSceVideodec2
// H.264), sound (sound.cpp, sceAudioOut: the game's Opus, menu music, button sounds), the
// controller (src/pad/padio.cpp, shared with the PS5: the menus, the pad to the host while joined,
// the host's rumble and light bar, the other signed-in users' controllers on seats of their own),
// the signed-in user and the system language, room voice (src/voice/voice_io.cpp, shared with the
// PS5: the microphone through libSceAudioIn, the others' voices mixed into sound.cpp's output).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/app.hpp"
#include "../app/log.hpp"
#include "../app/platform.hpp"
#include "../core/files.hpp"
#include "../net/net.hpp"
#include "../pad/padio.hpp"
#include "../ui/canvas.hpp"
#include "../ui/i18n.hpp"
#include "../ui/strings.hpp"
#include "../voice/voice_io.hpp"
#include "console.hpp"
#include "sys4.hpp"

#include <cerrno>
#include <csignal>
#include <pthread.h>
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
        padio::rumble(0, 0);
    }
    void video_header(const std::uint8_t *d, std::size_t n) override { ps4::video::header(d, n); }
    void video(const std::uint8_t *d, std::size_t n, std::uint64_t) override { ps4::video::access_unit(d, n); }
    void audio_header(const std::uint8_t *d, std::size_t n) override { ps4::sound::stream_header(d, n); }
    void audio(std::uint16_t index, const std::uint8_t *d, std::size_t n) override
    {
        ps4::sound::stream_packet(index, d, n);
    }
    void rumble(std::uint8_t l, std::uint8_t r) override { padio::rumble(l, r); }
    void light(std::uint8_t r, std::uint8_t g, std::uint8_t b) override { padio::light(r, g, b); }
    bool wants_keyframe() override { return ps4::video::wants_keyframe(); }
    void voice(std::uint8_t speaker, std::uint16_t seq, const std::uint8_t *d, std::size_t n) override
    {
        voice_io::packet(speaker, seq, d, n);
    }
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

// A seat of its own for another controller on this console, as on the PS5: no picture or sound,
// its rumble and light to that user's controller.
class SeatSinks final : public GuestSinks
{
  public:
    int user = -1;
    void begin(bool) override {}
    void end() override { padio::extra_rumble(user, 0, 0); }
    void video_header(const std::uint8_t *, std::size_t) override {}
    void video(const std::uint8_t *, std::size_t, std::uint64_t) override {}
    void audio_header(const std::uint8_t *, std::size_t) override {}
    void audio(std::uint16_t, const std::uint8_t *, std::size_t) override {}
    void rumble(std::uint8_t l, std::uint8_t r) override { padio::extra_rumble(user, l, r); }
    void light(std::uint8_t r, std::uint8_t g, std::uint8_t b) override { padio::extra_light(user, r, g, b); }
    bool wants_keyframe() override { return false; }
    void stats(char *out, std::size_t cap) override { std::snprintf(out, cap, "\"frames\":0,\"decoder\":\"none\""); }
};
std::uint8_t *msg_buf[2];
std::int32_t user_id = -1;
char user_name_buf[32];

std::uint8_t *load_asset(const char *path, std::size_t *len) noexcept
{
    // The size comes from lseek, not fstat: the toolchain's struct stat need not be the kernel's, and a
    // wrong st_size made every asset look empty. Each failure is logged with its step and errno.
    *len = 0;
    const int fd = open(path, O_RDONLY);
    if (fd < 0)
    {
        log("asset %s: open failed, errno %d", path, errno);
        return nullptr;
    }
    const off_t size = lseek(fd, 0, SEEK_END);
    if (size <= 0 || lseek(fd, 0, SEEK_SET) != 0)
    {
        log("asset %s: size %lld, errno %d", path, static_cast<long long>(size), errno);
        close(fd);
        return nullptr;
    }
    auto *d = static_cast<std::uint8_t *>(std::malloc(static_cast<std::size_t>(size)));
    if (!d)
    {
        log("asset %s: no memory for %lld bytes", path, static_cast<long long>(size));
        close(fd);
        return nullptr;
    }
    std::size_t got = 0;
    while (got < static_cast<std::size_t>(size))
    {
        const long r = read(fd, d + got, static_cast<std::size_t>(size) - got);
        if (r <= 0)
        {
            log("asset %s: read stopped at %zu of %lld (r %ld, errno %d)", path, got, static_cast<long long>(size), r, errno);
            break;
        }
        got += static_cast<std::size_t>(r);
    }
    close(fd);
    *len = got;
    return d;
}
} // namespace

namespace play::platform
{
Input input() noexcept { return padio::input(); }
void stream_pad(Guest *guest) noexcept
{
    padio::stream_to(guest);
    voice_io::set_guest(guest);
}
Chords chords() noexcept { return padio::chords(); }
Chords chords_peek() noexcept { return padio::chords_peek(); }
void pad_to_menu(bool on) noexcept { padio::to_menu(on); }
// The DualShock 4's SHARE button is the system's (assumed never reported to an app, so there is no
// Create bit to talk with): platform::kTalkButton is false here and the app never asks for it.
void ptt_on_create(bool on) noexcept { padio::ptt_on_create(on); }
void voice_allow(const voice::Allow &a) noexcept { voice_io::allow(a); }
MicState mic_state() noexcept { return voice_io::state(); }
void voice_volume(int speaker, int percent, bool muted) noexcept { voice_io::volume(speaker, percent, muted); }
void voice_duck(int level) noexcept { voice_io::duck(level); }
std::uint32_t voice_speaking() noexcept { return voice_io::speaking(); }
// Hosting is the PS5's (the PS4 app has no Host): kept for the shared code.
void host_voice(Companion *c) noexcept { voice_io::set_host(c); }
void voice_packet(std::uint8_t speaker, std::uint16_t seq, const std::uint8_t *opus, std::size_t len) noexcept
{
    voice_io::packet(speaker, seq, opus, len);
}
int local_pads(LocalPad *out) noexcept
{
    padio::Extra e[padio::kExtra];
    const int n = padio::extras(e);
    for (int i = 0; i < kLocalPads && i < padio::kExtra; ++i)
    {
        out[i] = LocalPad{};
        out[i].user = e[i].user;
        std::snprintf(out[i].name, sizeof out[i].name, "%s", e[i].name);
        out[i].connected = e[i].connected;
        out[i].cross = e[i].cross;
        out[i].in_front = e[i].in_front;
    }
    return n;
}
void attach_pad(int user, Guest *g) noexcept { padio::attach(user, g); }
bool pad_leave(int user) noexcept { return padio::extra_leave(user); }
GuestSinks &seat_sinks(int place, int user) noexcept
{
    static SeatSinks s[kLocalPads];
    SeatSinks &x = s[place < 0 ? 0 : place % kLocalPads];
    x.user = user;
    return x;
}
std::uint8_t *seat_buffer(int place, std::size_t *cap) noexcept
{
    // as the PS5's: 256 KiB each, made when first used
    static std::uint8_t *b[kLocalPads] = {};
    const int i = place < 0 ? 0 : place % kLocalPads;
    if (!b[i])
        b[i] = static_cast<std::uint8_t *>(std::malloc(256 * 1024));
    *cap = b[i] ? 256 * 1024 : 0;
    return b[i];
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
    padio::stream_to(nullptr); // the host's rumble off, the light bar back to the system
    sceKernelUsleep(50000);
    const int rc = sceSystemServiceLoadExec("exit", nullptr);
    log("app: sceSystemServiceLoadExec returned %#x", rc);
    // The system normally ends the app within moments; if it said no or never does, end here
    // rather than sit on a frozen screen.
    for (int i = 0; i < 30; ++i)
        sceKernelUsleep(100000);
    log("app: still running 3 s after the exit request, ending");
    _exit(0);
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

namespace
{
// The PS4 app on a PS5 (console.hpp): it says so, in the console's language, and closes on ✕ or ○.
// Nothing else starts (no network, no rooms, no sound).
[[noreturn]] void refuse_on_ps5(std::uint32_t *px, const ui::Image &bg, const ui::Image &logo) noexcept
{
    const int lang = ui::i18n::from_system_id(platform::system_language());
    if (lang > 0)
    {
        char path[48];
        std::snprintf(path, sizeof path, "i18n/%s.bin", ui::i18n::code(lang));
        std::size_t len = 0;
        const std::uint8_t *d = platform::asset(path, &len);
        if (!d || !ui::i18n::load(d, len) || ui::i18n::strings() != static_cast<std::uint32_t>(ui::S::count_))
            ui::i18n::use_english();
    }
    for (;;)
    {
        ui::Canvas c(px);
        if (bg.w)
            c.copy_from(bg);
        else
            c.clear(ui::color::bg);
        if (logo.w)
            c.image(logo, 1480, 330); // where the app's other screens have it
        const int y = 420 + c.text_wrap(ui::Font::title, 160, 420, 1200, ui::tr(ui::S::ps4_on_ps5), ui::color::text);
        int x = 160;
        x += c.button(ui::Canvas::Glyph::cross, x, y + 60, 44) + 12;
        c.text(ui::Font::small, x, y + 82 - ui::font_height(ui::Font::small) / 2, ui::tr(ui::S::hint_close),
               ui::color::muted);
        platform::present(px);
        if (platform::input().pressed & (proto::pad::kCross | proto::pad::kCircle))
            platform::exit_app();
        sceKernelUsleep(16000);
    }
}
// The PS4 closing the app (PS button > Close Application) runs the exit handlers: say so in the log,
// then end without running destructors, which other threads may still be using.
void closed_by_system() noexcept
{
    log("app: closed by the system");
    _exit(0);
}
void on_term(int) noexcept
{
    log("app: SIGTERM");
    _exit(0);
}
// 13.1.13's close handler never ran on the PS4 (the log just stops, then CE-34878-0): the PS4 ends
// the app some other way, and a thread most likely faults while it does. Say which signal, where
// and on which thread, then end quietly: the log tells the next close's story.
void on_fatal(int sig, siginfo_t *si, void *) noexcept
{
    log("app: signal %d (code %d) at %p on thread %#lx: ending", sig, si ? si->si_code : 0,
        si ? si->si_addr : nullptr, static_cast<unsigned long>(pthread_self()));
    _exit(0);
}
void catch_fatal() noexcept
{
    struct sigaction sa = {};
    sa.__sa_handler.__sa_sigaction = on_fatal; // the toolchain's sa_sigaction macro names a missing member
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    static const int kSigs[] = {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT, SIGHUP, SIGINT, SIGQUIT, SIGUSR1, SIGUSR2};
    for (const int sig : kSigs)
        sigaction(sig, &sa, nullptr);
    signal(SIGPIPE, SIG_IGN); // a closed socket is an error return, not the end of the app
}
// The close test (CE-34878-0 on every close, 13.1.13): /data/ps5upload-play/close-test.txt names
// parts to leave out at start ("video display pad voice sound net app"), so one installed build can
// tell which part makes the PS4 report an error when it closes the app. No file: everything starts.
// sceSystemServiceGetStatus's answer (SceSystemServiceStatus; the rest kept as reserved bytes).
struct SystemServiceStatus
{
    std::int32_t event_num;
    bool system_ui_overlaid;
    bool in_background;
    bool cpu_mode7_normal;
    bool live_streaming;
    bool out_of_vr_area;
    std::uint8_t reserved[251];
};
extern "C" int sceSystemServiceGetStatus(SystemServiceStatus *status);
char close_test[200] = {};
bool skip(const char *part) noexcept
{
    return close_test[0] && std::strstr(close_test, part) != nullptr;
}
} // namespace

int main()
{
    mkdir(kDir, 0777);
    char path[160];
    std::snprintf(path, sizeof path, "%s/log.txt", kDir);
    log_open(path);
    log("==== PS5Upload Play %s (PS4 spike, pid %d)", PLAY_VERSION, getpid());
    {
        std::snprintf(path, sizeof path, "%s/close-test.txt", kDir);
        const long n = platform::read_file(path, close_test, sizeof close_test - 1);
        close_test[n > 0 ? n : 0] = 0;
        if (close_test[0])
            log("close test: leaving out: %s", close_test);
    }
    // The decoder library and its compute queue first, as on the PS5.
    if (!skip("video") && !ps4::video::init())
        log("video: the decoder did not start; joining shows no picture");
    msg_buf[0] = static_cast<std::uint8_t *>(std::malloc(kMsgCap));
    msg_buf[1] = static_cast<std::uint8_t *>(std::malloc(kMsgCap));
    auto *ui_px = static_cast<std::uint32_t *>(std::malloc(ui::kW * ui::kH * 4));
    auto *layer = static_cast<std::uint32_t *>(std::malloc(ui::kW * ui::kH * 4));
    if (!ui_px || !layer || !msg_buf[0] || !msg_buf[1])
        platform::exit_app();
    std::size_t n = 0;
    if (std::uint8_t *font = load_asset("/app0/assets/font.bin", &n); !font)
        log("font: missing or unreadable");
    else if (!ui::font_load(font, n))
        log("font: %zu bytes read but not a usable font", n);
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
    if (!skip("display") && !ps4::display::open())
        log("display: did not open; nothing will show");
    if (!skip("pad"))
        padio::open(user_id, padio::Options{}); // no scePadSetVibrationMode on the PS4
    // A PS4 package on a PS5 (its PS4 mode): say so and stop here.
    {
        const auto cpu = ps4::console::read();
        log("cpu: %s, %s, signature %#x (family %xh, model %02xh)", cpu.brand[0] ? cpu.brand : "(no brand string)",
            cpu.amd ? "AMD" : "not AMD", cpu.eax, ps4::console::family_of(cpu.eax), ps4::console::model_of(cpu.eax));
        if (!ps4::console::is_ps4_cpu(cpu.amd, cpu.eax))
        {
            log("console: not a PS4's CPU (Jaguar, family 16h): this is a PS5 or something else; not starting");
            sceSystemServiceHideSplashScreen();
            refuse_on_ps5(ui_px, bg, logo);
        }
    }
    if (!skip("voice"))
        voice_io::init(user_id);                 // the mic opens only when switched on in a room
    std::size_t music_len = 0;
    std::uint8_t *music = load_asset("/app0/assets/music.pcm", &music_len);
    if (!skip("sound"))
        ps4::sound::init(music, music_len);
    if (!skip("net"))
        net::init();
    // Never destroyed: closing the app from the PS4's menu runs the exit handlers while the video,
    // sound, network and room threads still run, and a `static App`'s destructor then tore their
    // state down under them (CE-34878-0 on every close). The app ends at once instead.
    std::atexit(closed_by_system);
    signal(SIGTERM, on_term);
    catch_fatal();
    if (skip("app"))
    {
        log("close test: no app; splash: hide %#x", sceSystemServiceHideSplashScreen());
        for (;;)
        {
            if (!skip("display"))
            {
                ui::Canvas c(ui_px);
                if (bg.w)
                    c.copy_from(bg);
                else
                    c.clear(ui::color::bg);
                c.text(ui::Font::title, 160, 420, "Close test", ui::color::text);
                platform::present(ui_px);
            }
            ps4::gpu_done();
            sceKernelUsleep(16000);
        }
    }
    App &app = *new App(PLAY_VERSION, bg, logo);
    app.load_settings();
    app.frame(net::now_us(), ui_px, layer);
    log("splash: hide %#x", sceSystemServiceHideSplashScreen());
    std::uint64_t next_report = 0, next_status = 0;
    bool was_away = false;
    for (;;)
    {
        const std::uint64_t now = net::now_us();
        if (now >= next_status)
        {
            // The home screen or the PS menu over the app: the PS4 may close it from there, and a
            // decoder held then makes it report CE-34878-0. Given back until the app is back.
            next_status = now + 100000;
            SystemServiceStatus ss{};
            if (sceSystemServiceGetStatus(&ss) == 0)
            {
                const bool away = ss.system_ui_overlaid || ss.in_background;
                if (away != was_away)
                {
                    log("app: %s (overlaid %d, background %d)", away ? "behind the PS4's screens" : "back",
                        ss.system_ui_overlaid, ss.in_background);
                    ps4::video::set_away(away);
                    was_away = away;
                }
            }
        }
        app.frame(now, ui_px, layer);
        ps4::gpu_done();
        if (now >= next_report)
        {
            next_report = now + 10000000;
            const auto v = ps4::video::stats();
            const auto s = ps4::sound::stats();
            const auto d = ps4::display::stats();
            const auto r = padio::rumbles();
            if (v.decoded || s.decoded)
                log("stats: pictures decoded %u shown %u skipped %u dropped %u errors %u key waits %u, decode %.2f ms, "
                    "convert %.2f ms, flips %u (waits %u), gaps over 25 ms %u, worst %.1f ms; sound decoded %u "
                    "concealed %u recovered %u underruns %u dropped %u late %u; pad frames %u; rumble set %u times "
                    "(%u on, last %#x)",
                    v.decoded, v.shown, v.skipped, v.dropped, v.errors, v.key_waits, static_cast<double>(v.decode_ms),
                    static_cast<double>(d.convert_ms), d.flips, d.waits, d.slow, static_cast<double>(d.worst_ms),
                    s.decoded, s.concealed, s.recovered, s.underruns, s.dropped, s.late, padio::sent(), r.calls,
                    r.nonzero, static_cast<unsigned>(r.last_rc));
        }
        sceKernelUsleep(8000);
    }
}
