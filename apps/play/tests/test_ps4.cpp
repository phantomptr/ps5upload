// PS5Upload Play - host unit tests for the PS4 port: the picture conversion (src/ps4/nv12.cpp):
// NV12 to A8R8G8B8 against a floating-point BT.709 reference, the decoder's pitch, scaling 720p to
// the 1080p screen, rows split between threads, and the overlay; and the controller
// (core/padmap.cpp, shared with the PS5): a DualShock 4 sample as scePadRead fills it, to the pad
// frame the engine reads. make -C apps/play unit.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../src/core/padmap.hpp"
#include "../src/core/proto.hpp"
#include "../src/ps4/console.hpp"
#include "../src/ps4/nv12.hpp"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <vector>

namespace
{
int failures = 0, checks = 0;
#define CHECK(cond)                                                                                          \
    do                                                                                                       \
    {                                                                                                        \
        ++checks;                                                                                            \
        if (!(cond))                                                                                         \
        {                                                                                                    \
            ++failures;                                                                                      \
            std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                                     \
        }                                                                                                    \
    } while (0)

using namespace play::ps4;

int ch(std::uint32_t px, int shift)
{
    return static_cast<int>((px >> shift) & 0xff);
}

// BT.709 limited range, in floating point.
void reference(int y, int u, int v, int rgb[3])
{
    const double c = 255.0 / 219.0 * (y - 16), d = 255.0 / 224.0 * (u - 128), e = 255.0 / 224.0 * (v - 128);
    const double kr = 0.2126, kb = 0.0722, kg = 1 - kr - kb;
    const double r = c + 2 * (1 - kr) * e;
    const double g = c - 2 * kb * (1 - kb) / kg * d - 2 * kr * (1 - kr) / kg * e;
    const double b = c + 2 * (1 - kb) * d;
    const double f[3] = {r, g, b};
    for (int i = 0; i < 3; ++i)
        rgb[i] = static_cast<int>(std::lround(f[i] < 0 ? 0 : f[i] > 255 ? 255 : f[i]));
}

void test_pixel_reference()
{
    int worst = 0;
    bool alpha = true;
    for (int y = 0; y < 256; ++y)
        for (int u = 0; u < 256; u += 3)
            for (int v = 0; v < 256; v += 3)
            {
                int ref[3];
                reference(y, u, v, ref);
                const std::uint32_t px = play::ps4::nv12::pixel(y, u, v);
                alpha = alpha && (px >> 24) == 0xff;
                const int got[3] = {ch(px, 16), ch(px, 8), ch(px, 0)};
                for (int i = 0; i < 3; ++i)
                {
                    const int dlt = std::abs(got[i] - ref[i]);
                    worst = dlt > worst ? dlt : worst;
                }
            }
    std::printf("pixel: worst difference from the BT.709 reference %d\n", worst);
    CHECK(worst <= 2);
    CHECK(alpha);
    // black, white, and BT.709 limited-range red, green and blue
    CHECK(nv12::pixel(16, 128, 128) == 0xff000000u);
    CHECK(nv12::pixel(235, 128, 128) == 0xffffffffu);
    const std::uint32_t red = nv12::pixel(63, 102, 240), green = nv12::pixel(173, 42, 26),
                        blue = nv12::pixel(32, 240, 118);
    CHECK(ch(red, 16) >= 252 && ch(red, 8) <= 3 && ch(red, 0) <= 3);
    CHECK(ch(green, 16) <= 3 && ch(green, 8) >= 252 && ch(green, 0) <= 3);
    CHECK(ch(blue, 16) <= 3 && ch(blue, 8) <= 3 && ch(blue, 0) >= 252);
}

// A test picture in exactly-sized planes (the sanitizer sees a read past them).
struct TestPic
{
    std::vector<std::uint8_t> y, uv;
    nv12::Picture p;
    TestPic(unsigned w, unsigned h, std::size_t pitch, unsigned seed)
        : y(pitch * h), uv(pitch * ((h + 1) / 2))
    {
        unsigned s = seed;
        auto next = [&s] {
            s = s * 1103515245u + 12345u;
            return static_cast<std::uint8_t>(s >> 16);
        };
        for (auto &b : y)
            b = 0xab; // padding past the width
        for (auto &b : uv)
            b = 0xcd;
        for (unsigned r = 0; r < h; ++r)
            for (unsigned x = 0; x < w; ++x)
                y[r * pitch + x] = next();
        for (unsigned r = 0; r < (h + 1) / 2; ++r)
            for (unsigned x = 0; x < ((w + 1) & ~1u); ++x)
                uv[r * pitch + x] = next();
        p.y = y.data();
        p.uv = uv.data();
        p.pitch = pitch;
        p.w = w;
        p.h = h;
    }
    std::uint32_t at(unsigned x, unsigned r) const
    {
        const std::uint8_t *uvr = &uv[(r / 2) * p.pitch];
        return nv12::pixel(y[r * p.pitch + x], uvr[x & ~1u], uvr[x | 1u]);
    }
};

struct Scratch
{
    std::vector<std::uint32_t> src = std::vector<std::uint32_t>(nv12::kMaxSrcW),
                               out = std::vector<std::uint32_t>(nv12::kMaxOutW);
};

// Every screen pixel against the source pixel its scale table names.
bool matches(const TestPic &t, const nv12::Scale &s, const std::uint32_t *dst)
{
    for (unsigned y = 0; y < s.out_h; ++y)
        for (unsigned x = 0; x < s.out_w; ++x)
            if (dst[std::size_t{y} * s.out_w + x] != t.at(s.x[x], s.y[y]))
            {
                std::printf("  differs at %u,%u\n", x, y);
                return false;
            }
    return true;
}

void test_full_size_with_pitch()
{
    TestPic t(1920, 1080, 2048, 1);
    auto s = std::make_unique<nv12::Scale>();
    CHECK(nv12::make_scale(*s, 1920, 1080, 1920, 1080));
    CHECK(s->x[1919] == 1919 && s->y[1079] == 1079);
    std::vector<std::uint32_t> dst(1920 * 1080);
    Scratch sc;
    nv12::convert_rows(t.p, *s, dst.data(), 1920, 0, 1080, nullptr, 0, 0, sc.src.data(), sc.out.data());
    CHECK(matches(t, *s, dst.data()));
    // The padding past the width is never read: changing it changes nothing.
    std::vector<std::uint32_t> again(1920 * 1080);
    for (unsigned r = 0; r < 1080; ++r)
        std::memset(&t.y[r * 2048 + 1920], 0x11, 128);
    for (unsigned r = 0; r < 540; ++r)
        std::memset(&t.uv[r * 2048 + 1920], 0x22, 128);
    nv12::convert_rows(t.p, *s, again.data(), 1920, 0, 1080, nullptr, 0, 0, sc.src.data(), sc.out.data());
    CHECK(dst == again);
}

void test_720p_scaled()
{
    TestPic t(1280, 720, 1280 + 256, 2);
    auto s = std::make_unique<nv12::Scale>();
    CHECK(nv12::make_scale(*s, 1280, 720, 1920, 1080));
    // 1.5x: columns 0,0,1,2,2,3,... and the last screen pixel takes the last source pixel
    CHECK(s->x[0] == 0 && s->x[1] == 0 && s->x[2] == 1 && s->x[3] == 2 && s->x[1919] == 1279);
    CHECK(s->y[0] == 0 && s->y[1079] == 719);
    std::vector<std::uint32_t> dst(1920 * 1080);
    Scratch sc;
    nv12::convert_rows(t.p, *s, dst.data(), 1920, 0, 1080, nullptr, 0, 0, sc.src.data(), sc.out.data());
    CHECK(matches(t, *s, dst.data()));

    // Four threads' worth of rows, each with its own scratch, give the same picture.
    std::vector<std::uint32_t> parts(1920 * 1080, 0x12345678u);
    Scratch sc4[4];
    for (unsigned p = 0; p < 4; ++p)
        nv12::convert_rows(t.p, *s, parts.data(), 1920, 1080 * p / 4, 1080 * (p + 1) / 4, nullptr, 0, 0,
                           sc4[p].src.data(), sc4[p].out.data());
    CHECK(parts == dst);
}

void test_odd_and_small_sizes()
{
    // An odd width and height: the last column and row stay inside the planes.
    TestPic t(853, 481, 854, 3);
    auto s = std::make_unique<nv12::Scale>();
    CHECK(nv12::make_scale(*s, 853, 481, 1920, 1080));
    std::vector<std::uint32_t> dst(1920 * 1080);
    Scratch sc;
    nv12::convert_rows(t.p, *s, dst.data(), 1920, 0, 1080, nullptr, 0, 0, sc.src.data(), sc.out.data());
    CHECK(matches(t, *s, dst.data()));
    // Sizes it cannot show.
    CHECK(!nv12::make_scale(*s, 0, 720, 1920, 1080));
    CHECK(!nv12::make_scale(*s, 3840, 2160, 1920, 1080));
    CHECK(!nv12::make_scale(*s, 1280, 720, 3840, 2160));
    CHECK(nv12::make_scale(*s, 1920, 1088, 1920, 1080)); // a macroblock-rounded height still fits
}

void test_overlay()
{
    TestPic t(1280, 720, 1280, 4);
    auto s = std::make_unique<nv12::Scale>();
    nv12::make_scale(*s, 1280, 720, 1920, 1080);
    std::vector<std::uint32_t> layer(1920 * 1080, 0);
    // top band: opaque red (the app's RGBA words: R in the low byte); bottom band: half-alpha blue
    for (unsigned i = 0; i < 1920 * 100; ++i)
        layer[i] = 0xff0000ffu;
    for (unsigned i = 1920 * 1000; i < 1920 * 1080; ++i)
        layer[i] = 0x80ff0000u;
    // a transparent overlay pixel in the band keeps the picture
    layer[1920 * 50 + 7] = 0x00ffffffu;
    std::vector<std::uint32_t> plain(1920 * 1080), dst(1920 * 1080);
    Scratch sc;
    nv12::convert_rows(t.p, *s, plain.data(), 1920, 0, 1080, nullptr, 0, 0, sc.src.data(), sc.out.data());
    nv12::convert_rows(t.p, *s, dst.data(), 1920, 0, 1080, layer.data(), 100, 80, sc.src.data(), sc.out.data());
    CHECK(dst[0] == 0xffff0000u && dst[1920 * 99 + 1919] == 0xffff0000u);
    CHECK(dst[1920 * 50 + 7] == plain[1920 * 50 + 7]);
    // between the bands: the picture
    CHECK(std::memcmp(&dst[1920 * 100], &plain[1920 * 100], 1920 * 900 * 4) == 0);
    // bottom band: half way to blue
    const std::uint32_t p = plain[1920 * 1040 + 300], o = dst[1920 * 1040 + 300];
    CHECK(std::abs(ch(o, 0) - (255 * 128 + ch(p, 0) * 127) / 255) <= 1);
    CHECK(std::abs(ch(o, 16) - ch(p, 16) * 127 / 255) <= 1);
    CHECK((o >> 24) == 0xff);
    // blend_row alone
    std::uint32_t row[2] = {0xff102030u, 0xff102030u};
    const std::uint32_t ovr[2] = {0xff0000ffu, 0u};
    nv12::blend_row(row, ovr, 2);
    CHECK(row[0] == 0xffff0000u && row[1] == 0xff102030u);
}

// convert_row (SSE4.1 in a btver2 build) against the scalar path, bit for bit: every Y with every
// U,V pair, then random rows of every width up to 70 at odd offsets (the 8-pixel steps, the
// scalar tail, an odd last pixel).
void test_row_paths_equal()
{
    std::printf("rows: convert_row takes the %s path\n", nv12::row_path());
    std::vector<std::uint8_t> y(256 + 1), uv(256 + 2);
    std::vector<std::uint32_t> a(256 + 1), b(256 + 1);
    for (int i = 0; i < 256; ++i)
        y[i] = static_cast<std::uint8_t>(i);
    unsigned bad = 0;
    for (int u = 0; u < 256; ++u)
        for (int v = 0; v < 256; ++v)
        {
            for (int i = 0; i < 256; i += 2)
                uv[i] = static_cast<std::uint8_t>(u), uv[i + 1] = static_cast<std::uint8_t>(v);
            nv12::convert_row(y.data(), uv.data(), 256, a.data());
            nv12::convert_row_scalar(y.data(), uv.data(), 256, b.data());
            if (std::memcmp(a.data(), b.data(), 256 * 4) != 0)
                ++bad;
        }
    CHECK(bad == 0);
    // the scalar path is the per-pixel formula
    nv12::convert_row_scalar(y.data(), uv.data(), 256, b.data());
    CHECK(b[0] == nv12::pixel(0, uv[0], uv[1]) && b[255] == nv12::pixel(255, uv[0], uv[1]));

    unsigned s = 77;
    auto next = [&s] {
        s = s * 1103515245u + 12345u;
        return static_cast<std::uint8_t>(s >> 16);
    };
    bad = 0;
    for (unsigned w = 1; w <= 70; ++w)
        for (unsigned off = 0; off < 3; ++off)
        {
            // exactly sized (the sanitizer sees a read past the row); chroma rounded up to pairs
            std::vector<std::uint8_t> yy(off + w), cc(off + ((w + 1) & ~1u));
            for (auto &x : yy)
                x = next();
            for (auto &x : cc)
                x = next();
            std::vector<std::uint32_t> o1(w + 1, 0x5a5a5a5au), o2(w + 1, 0x5a5a5a5au);
            nv12::convert_row(yy.data() + off, cc.data() + off, w, o1.data());
            nv12::convert_row_scalar(yy.data() + off, cc.data() + off, w, o2.data());
            if (o1 != o2 || o1[w] != 0x5a5a5a5au)
                ++bad;
        }
    CHECK(bad == 0);
}

void test_ui_row()
{
    const std::uint32_t in[3] = {0x00332211u, 0xff0000ffu, 0x80ffffffu}; // R,G,B,A bytes
    std::uint32_t out[3];
    nv12::ui_row(in, out, 3);
    CHECK(out[0] == 0xff112233u);
    CHECK(out[1] == 0xffff0000u);
    CHECK(out[2] == 0xffffffffu);
}

// ---- the controller ------------------------------------------------------------------------------
namespace pb = play::proto::pad;
using play::PadSample;
namespace padmap = play::padmap;

void put16(std::uint8_t *p, unsigned v)
{
    p[0] = static_cast<std::uint8_t>(v), p[1] = static_cast<std::uint8_t>(v >> 8);
}
void put32(std::uint8_t *p, std::uint32_t v)
{
    for (int i = 0; i < 4; ++i)
        p[i] = static_cast<std::uint8_t>(v >> (8 * i));
}
void putf(std::uint8_t *p, float f)
{
    std::memcpy(p, &f, 4);
}
float getf(const std::uint8_t *p)
{
    float f;
    std::memcpy(&f, p, 4);
    return f;
}

// A DualShock 4 sample laid out byte by byte as the PS4 SDK's ScePadData (OpenOrbis's
// OrbisPadData): buttons, sticks, triggers, orientation, acceleration, angular velocity, touch
// data, connected, timestamp, extension unit, connected count.
PadSample ds4_bytes()
{
    std::uint8_t raw[120] = {};
    put32(raw + 0x00, pb::kCross | pb::kR1 | pb::kTouchpad);
    raw[0x04] = 10, raw[0x05] = 250, raw[0x06] = 128, raw[0x07] = 1; // lx ly rx ry
    raw[0x08] = 200, raw[0x09] = 7;                                    // l2 r2
    putf(raw + 0x0c, 1.0f);                                            // orientation w..
    putf(raw + 0x1c, 0.25f), putf(raw + 0x20, -1.0f), putf(raw + 0x24, 0.5f); // acceleration (g)
    putf(raw + 0x28, 1.5f), putf(raw + 0x2c, -0.75f), putf(raw + 0x30, 3.0f); // angular velocity (rad/s)
    raw[0x34] = 2;                                                     // touches
    put16(raw + 0x3c, 960), put16(raw + 0x3e, 471), raw[0x40] = 7;    // touch 0: x y id
    put16(raw + 0x44, 1919), put16(raw + 0x46, 942), raw[0x48] = 8;   // touch 1 (the far corner)
    raw[0x4c] = 1;                                                     // connected
    put32(raw + 0x50, 0x12345678);                                     // timestamp
    raw[0x68] = 1;                                                     // connected count
    PadSample s;
    std::memcpy(&s, raw, sizeof s);
    return s;
}

// scePadGetControllerInformation's bytes: f32 pixel density, then the touchpad's resolution.
void info_bytes(std::uint8_t *info, unsigned w, unsigned h)
{
    std::memset(info, 0, 64);
    putf(info, 44.86f);
    put16(info + 4, w), put16(info + 6, h);
}

void test_pad_layout()
{
    CHECK(sizeof(PadSample) == 120);
    CHECK(offsetof(PadSample, lx) == 4 && offsetof(PadSample, r2) == 9);
    CHECK(offsetof(PadSample, orientation) == 0x0c);
    CHECK(offsetof(PadSample, timestamp) == 0x50);
    CHECK(offsetof(PadSample, extension) == 0x58);
    CHECK(offsetof(PadSample, connected_count) == 0x68);
    const PadSample s = ds4_bytes();
    CHECK(s.connected == 1 && s.connected_count == 1 && s.timestamp == 0x12345678);
    CHECK(s.touch_count == 2 && s.touch[0].x == 960 && s.touch[0].y == 471 && s.touch[0].id == 7);
    CHECK(s.accel[1] == -1.0f && s.gyro[2] == 3.0f);
}

void test_pad_touchpad_info()
{
    std::uint8_t info[64];
    padmap::Touchpad t;
    CHECK(t.w == 1920 && t.h == 1080);
    info_bytes(info, 1920, 943); // the DualShock 4's touchpad
    CHECK(padmap::touchpad_from_info(info, t));
    CHECK(t.w == 1920 && t.h == 943);
    // nonsense keeps what was there
    info_bytes(info, 0, 0);
    CHECK(!padmap::touchpad_from_info(info, t));
    info_bytes(info, 5000, 943);
    CHECK(!padmap::touchpad_from_info(info, t));
    info_bytes(info, 1920, 99);
    CHECK(!padmap::touchpad_from_info(info, t));
    CHECK(t.w == 1920 && t.h == 943);
}

void test_pad_to_state()
{
    std::uint8_t info[64];
    info_bytes(info, 1920, 943);
    padmap::Touchpad tp;
    padmap::touchpad_from_info(info, tp);
    const PadSample s = ds4_bytes();
    const auto st = padmap::to_state(s, pb::kCross | pb::kR1, tp);
    CHECK(st.buttons == (pb::kCross | pb::kR1)); // the chords' result, not the sample's bits
    CHECK(st.lx == 10 && st.ly == 250 && st.rx == 128 && st.ry == 1 && st.l2 == 200 && st.r2 == 7);
    CHECK(st.touches == 2);
    // 1920 x 943 to the engine's 1920 x 1080
    CHECK(st.touch[0].id == 7 && st.touch[0].x == 960 && st.touch[0].y == 471u * 1080u / 943u);
    CHECK(st.touch[1].id == 8 && st.touch[1].x == 1919 && st.touch[1].y == 1078);
    CHECK(st.has_motion);
    CHECK(st.gyro[0] == 1.5f && st.gyro[1] == -0.75f && st.gyro[2] == 3.0f);
    CHECK(st.accel[0] == 0.25f && st.accel[1] == -1.0f && st.accel[2] == 0.5f);

    // past the reported size (or a wrong size): clamped to the engine's range
    PadSample big = s;
    big.touch[0].x = 4000, big.touch[0].y = 4000;
    const auto b = padmap::to_state(big, 0, tp);
    CHECK(b.touch[0].x == 1919 && b.touch[0].y == 1079);
    // more than two touches reported: two go
    big.touch_count = 3;
    CHECK(padmap::to_state(big, 0, tp).touches == 2);
    big.touch_count = 0;
    CHECK(padmap::to_state(big, 0, tp).touches == 0);
    // with the default size (no information) the coordinates pass unscaled
    const auto d = padmap::to_state(s, 0, padmap::Touchpad{});
    CHECK(d.touch[0].x == 960 && d.touch[0].y == 471);
}

void test_pad_menu_bits()
{
    PadSample s = padmap::neutral();
    CHECK(padmap::sticks_as_dpad(s) == 0);
    s.lx = 63;
    CHECK(padmap::sticks_as_dpad(s) == pb::kLeft);
    s.lx = 64;
    CHECK(padmap::sticks_as_dpad(s) == 0);
    s.lx = 192;
    CHECK(padmap::sticks_as_dpad(s) == 0);
    s.lx = 193, s.ly = 0;
    CHECK(padmap::sticks_as_dpad(s) == (pb::kRight | pb::kUp));
    s.lx = 128, s.ly = 255;
    CHECK(padmap::sticks_as_dpad(s) == pb::kDown);
    // the right stick is not the d-pad
    s = padmap::neutral();
    s.rx = 0, s.ry = 255;
    CHECK(padmap::sticks_as_dpad(s) == 0);

    s = padmap::neutral();
    s.buttons = pb::kCircle;
    s.lx = 0;
    CHECK(padmap::in_front(s));
    CHECK(padmap::menu_held(s) == (pb::kCircle | pb::kLeft));
    // the system has the pad: nothing held
    s.buttons |= pb::kIntercepted;
    CHECK(!padmap::in_front(s));
    CHECK(padmap::menu_held(s) == 0);
}

void test_pad_fold()
{
    PadSample cur = padmap::neutral();
    PadSample s[4];
    for (auto &x : s)
        x = padmap::neutral();
    // ✕ down and up again between two reads: still one press
    s[0].buttons = pb::kCross;
    CHECK(padmap::fold(cur, s, 2) == pb::kCross);
    CHECK(cur.buttons == 0);
    // held across reads: reported once
    s[0].buttons = pb::kSquare;
    CHECK(padmap::fold(cur, s, 1) == pb::kSquare);
    CHECK(padmap::fold(cur, s, 1) == 0);
    // the stick pushed left is a d-pad press
    s[0] = padmap::neutral();
    s[0].lx = 0;
    CHECK(padmap::fold(cur, s, 1) == (pb::kLeft));
    // while the system has the pad nothing goes down; ○ pressed once back in front counts
    s[0] = padmap::neutral();
    s[0].buttons = pb::kIntercepted;
    s[1] = padmap::neutral();
    s[1].buttons = pb::kIntercepted;
    CHECK(padmap::fold(cur, s, 2) == 0);
    s[0].buttons = pb::kCircle;
    CHECK(padmap::fold(cur, s, 1) == pb::kCircle);
    // a failed read (negative) or no samples changes nothing
    const PadSample before = cur;
    CHECK(padmap::fold(cur, s, -1) == 0);
    CHECK(padmap::fold(cur, s, 0) == 0);
    CHECK(std::memcmp(&before, &cur, sizeof cur) == 0);
}

void test_pad_timing()
{
    // a change goes at once
    CHECK(padmap::due(true, 1000, 1000, 1000));
    // motion alone every 8 ms (125 a second)
    CHECK(!padmap::due(false, 8999, 1000, 1000));
    CHECK(padmap::due(false, 9000, 1000, 1000));
    // the heartbeat every 100 ms even when the motion clock was just reset
    CHECK(padmap::due(false, 101000, 1000, 100000));
    // another controller's seat: change or heartbeat only
    CHECK(padmap::due_extra(true, 5, 5));
    CHECK(!padmap::due_extra(false, 9000, 1000));
    CHECK(!padmap::due_extra(false, 100999, 1000));
    CHECK(padmap::due_extra(false, 101000, 1000));
}

void test_pad_rumble_light()
{
    std::uint8_t m[2];
    padmap::unpack_rumble(padmap::pack_rumble(255, 1), m);
    CHECK(m[0] == 255 && m[1] == 1); // {large (left), small (right)}
    padmap::unpack_rumble(padmap::pack_rumble(0, 0), m);
    CHECK(m[0] == 0 && m[1] == 0);
    std::uint8_t c[4] = {9, 9, 9, 9};
    CHECK(padmap::unpack_light(padmap::pack_light(255, 128, 0), c));
    CHECK(c[0] == 255 && c[1] == 128 && c[2] == 0 && c[3] == 0);
    // black is a colour, not a reset
    CHECK(padmap::unpack_light(padmap::pack_light(0, 0, 0), c));
    CHECK(!padmap::unpack_light(padmap::kLightReset, c));
}

// The whole way: a DualShock 4 sample to the bytes the engine parses (join.rs parse_pad).
void test_pad_frame_from_ds4()
{
    std::uint8_t info[64];
    info_bytes(info, 1920, 943);
    padmap::Touchpad tp;
    padmap::touchpad_from_info(info, tp);
    PadSample s = ds4_bytes();
    const auto st = padmap::to_state(s, s.buttons, tp);
    std::uint8_t f[play::proto::kPadFrameMax];
    const std::size_t n = play::proto::pad_frame(f, sizeof f, 42, st, true);
    CHECK(n == 16 + 2 * 5 + 25);
    CHECK(f[0] == 0x01);
    CHECK(f[1] == 42 && f[2] == 0 && f[3] == 0 && f[4] == 0);
    const std::uint32_t buttons = f[5] | f[6] << 8 | f[7] << 16 | static_cast<std::uint32_t>(f[8]) << 24;
    CHECK(buttons == (pb::kCross | pb::kR1 | pb::kTouchpad));
    CHECK(f[9] == 10 && f[10] == 250 && f[11] == 128 && f[12] == 1 && f[13] == 200 && f[14] == 7);
    CHECK(f[15] == 2);
    CHECK(f[16] == 7 && (f[17] | f[18] << 8) == 960 && (f[19] | f[20] << 8) == 539);
    CHECK(f[21] == 8 && (f[22] | f[23] << 8) == 1919 && (f[24] | f[25] << 8) == 1078);
    CHECK(f[26] == 0x02);
    CHECK(getf(f + 27) == 1.5f && getf(f + 31) == -0.75f && getf(f + 35) == 3.0f); // gyro
    CHECK(getf(f + 39) == 0.25f && getf(f + 43) == -1.0f && getf(f + 47) == 0.5f); // accel
    // the system's bit never goes to the engine
    PadSample i = s;
    i.buttons |= pb::kIntercepted;
    const std::size_t m = play::proto::pad_frame(f, sizeof f, 1, padmap::to_state(i, i.buttons, tp), true);
    CHECK(m == n && (f[8] & 0x80) == 0);
    // too small a buffer: nothing written
    CHECK(play::proto::pad_frame(f, 20, 1, st, true) == 0);
}
} // namespace

// The PS5 check (src/ps4/console.hpp): the family from CPUID's signature, Jaguar only.
void test_console_cpu()
{
    using namespace play::ps4::console;
    CHECK(family_of(0x00700F01) == 0x16 && model_of(0x00700F01) == 0x00); // family 16h, model 00h
    CHECK(family_of(0x00730F01) == 0x16 && model_of(0x00730F01) == 0x30); // family 16h, model 30h
    CHECK(family_of(0x00870F10) == 0x17 && model_of(0x00870F10) == 0x71); // Zen 2 (family 17h)
    CHECK(family_of(0x00860F01) == 0x17);
    CHECK(family_of(0x00A20F12) == 0x19); // Zen 3
    CHECK(family_of(0x000906EA) == 0x6);  // not AMD's
    CHECK(is_ps4_cpu(true, 0x00700F01) && is_ps4_cpu(true, 0x00730F01));
    CHECK(!is_ps4_cpu(true, 0x00870F10) && !is_ps4_cpu(true, 0x00860F01) && !is_ps4_cpu(true, 0x00A20F12));
    CHECK(!is_ps4_cpu(false, 0x00700F01)); // a family 16h that is not AMD's
    CHECK(!is_ps4_cpu(true, 0));           // CPUID unread
}

int main()
{
    test_console_cpu();
    test_pixel_reference();
    test_full_size_with_pitch();
    test_720p_scaled();
    test_odd_and_small_sizes();
    test_overlay();
    test_ui_row();
    test_row_paths_equal();
    test_pad_layout();
    test_pad_touchpad_info();
    test_pad_to_state();
    test_pad_menu_bits();
    test_pad_fold();
    test_pad_timing();
    test_pad_rumble_light();
    test_pad_frame_from_ds4();
    std::printf("test_ps4: %d checks, %d failed\n", checks, failures);
    return failures ? 1 : 0;
}
