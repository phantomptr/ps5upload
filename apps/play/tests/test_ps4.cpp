// PS5Upload Play - host unit tests for the PS4 port's picture conversion (src/ps4/nv12.cpp):
// NV12 to A8R8G8B8 against a floating-point BT.709 reference, the decoder's pitch, scaling 720p to
// the 1080p screen, rows split between threads, and the overlay. make -C apps/play unit.
// SPDX-License-Identifier: GPL-3.0-or-later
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

void test_ui_row()
{
    const std::uint32_t in[3] = {0x00332211u, 0xff0000ffu, 0x80ffffffu}; // R,G,B,A bytes
    std::uint32_t out[3];
    nv12::ui_row(in, out, 3);
    CHECK(out[0] == 0xff112233u);
    CHECK(out[1] == 0xffff0000u);
    CHECK(out[2] == 0xffffffffu);
}
} // namespace

int main()
{
    test_pixel_reference();
    test_full_size_with_pitch();
    test_720p_scaled();
    test_odd_and_small_sizes();
    test_overlay();
    test_ui_row();
    std::printf("test_ps4: %d checks, %d failed\n", checks, failures);
    return failures ? 1 : 0;
}
