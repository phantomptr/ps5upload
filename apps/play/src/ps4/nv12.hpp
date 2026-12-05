// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): decoded NV12 pictures to the PS4 screen's
// A8R8G8B8 words (0xAARRGGBB; bytes B,G,R,A in memory). BT.709 limited range, the same integer
// formula as the PS5's display.cpp. Pictures smaller than the screen (720p, the likely PS4 stream)
// are scaled to fill it by nearest sample, as on the PS5. No console calls, so the host tests check
// it (tests/test_ps4.cpp). Built with SSE4.1 (the PS4's -march=btver2: Jaguar has SSE4.1 and AVX,
// no AVX2 or FMA), the rows are converted 8 pixels at a time, with exactly the scalar results.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <cstdint>

namespace play::ps4::nv12
{
constexpr unsigned kMaxOutW = 1920, kMaxOutH = 1080, kMaxSrcW = 1920, kMaxSrcH = 1088;

// One decoded picture: the luma plane, then the interleaved U,V plane (half height), both `pitch`
// bytes a row (the decoder's pitch, often larger than the width).
struct Picture
{
    const std::uint8_t *y = nullptr;
    const std::uint8_t *uv = nullptr;
    std::size_t pitch = 0;
    unsigned w = 0, h = 0;
};

// Which source column and row each screen pixel takes.
struct Scale
{
    unsigned src_w = 0, src_h = 0, out_w = 0, out_h = 0;
    std::uint16_t x[kMaxOutW];
    std::uint16_t y[kMaxOutH];
};
// False for a size it cannot show (zero, odd sizes are fine; larger than the limits is not).
bool make_scale(Scale &s, unsigned src_w, unsigned src_h, unsigned out_w, unsigned out_h) noexcept;

// One source row to A8R8G8B8 (`w` words): the SSE4.1 path when built with it, else the scalar one.
void convert_row(const std::uint8_t *y_row, const std::uint8_t *uv_row, unsigned w, std::uint32_t *out) noexcept;
// The plain C++ path (what the SSE4.1 one must equal, bit for bit).
void convert_row_scalar(const std::uint8_t *y_row, const std::uint8_t *uv_row, unsigned w,
                        std::uint32_t *out) noexcept;
// "sse4.1" or "scalar": the path convert_row takes in this build.
const char *row_path() noexcept;
// One A8R8G8B8 pixel (the reference the rows use).
std::uint32_t pixel(int y, int u, int v) noexcept;
// The app's overlay (R,G,B,A bytes, as its canvas) over an A8R8G8B8 row, `n` pixels.
void blend_row(std::uint32_t *row, const std::uint32_t *overlay_rgba, unsigned n) noexcept;

// Screen rows [y0, y1) of the picture, scaled, into `dst` (`dst_stride` words a row). `overlay` is
// the app's full-screen layer (or null); rows [0, ov_top) and [out_h - ov_bottom, out_h) of it are
// blended on top. `tmp_src` and `tmp_out` are scratch rows of kMaxSrcW and kMaxOutW words, one pair
// per thread: a source row is converted once even when the scaling repeats it.
void convert_rows(const Picture &p, const Scale &s, std::uint32_t *dst, std::size_t dst_stride, unsigned y0,
                  unsigned y1, const std::uint32_t *overlay, int ov_top, int ov_bottom, std::uint32_t *tmp_src,
                  std::uint32_t *tmp_out) noexcept;

// The app's RGBA canvas words to A8R8G8B8 (red and blue swapped, alpha opaque), `n` pixels.
void ui_row(const std::uint32_t *rgba, std::uint32_t *out, std::size_t n) noexcept;
} // namespace play::ps4::nv12
