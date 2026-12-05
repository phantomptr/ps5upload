// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): NV12 to the PS4 screen's A8R8G8B8 (nv12.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "nv12.hpp"

#include <cstring>

namespace play::ps4::nv12
{
namespace
{
inline std::uint32_t clamp8(int v) noexcept
{
    return static_cast<std::uint32_t>(v < 0 ? 0 : v > 255 ? 255 : v);
}

inline std::uint32_t blend_px(std::uint32_t px, std::uint32_t o) noexcept
{
    const std::uint32_t a = o >> 24;
    if (!a)
        return px;
    const std::uint32_t ia = 255 - a;
    // overlay: R low byte; screen: B low byte
    const std::uint32_t r = ((o & 0xff) * a + ((px >> 16) & 0xff) * ia) / 255;
    const std::uint32_t g = (((o >> 8) & 0xff) * a + ((px >> 8) & 0xff) * ia) / 255;
    const std::uint32_t b = (((o >> 16) & 0xff) * a + (px & 0xff) * ia) / 255;
    return 0xff000000u | r << 16 | g << 8 | b;
}
} // namespace

bool make_scale(Scale &s, unsigned src_w, unsigned src_h, unsigned out_w, unsigned out_h) noexcept
{
    if (!src_w || !src_h || !out_w || !out_h || src_w > kMaxSrcW || src_h > kMaxSrcH || out_w > kMaxOutW ||
        out_h > kMaxOutH)
        return false;
    for (unsigned x = 0; x < out_w; ++x)
        s.x[x] = static_cast<std::uint16_t>(x * src_w / out_w);
    for (unsigned y = 0; y < out_h; ++y)
        s.y[y] = static_cast<std::uint16_t>(y * src_h / out_h);
    s.src_w = src_w;
    s.src_h = src_h;
    s.out_w = out_w;
    s.out_h = out_h;
    return true;
}

std::uint32_t pixel(int y, int u, int v) noexcept
{
    // BT.709, limited range (the console's Remote Play stream), as src/ps5/display.cpp
    const int c = 298 * (y - 16) + 128;
    const int d = u - 128, e = v - 128;
    const std::uint32_t r = clamp8((c + 459 * e) >> 8);
    const std::uint32_t g = clamp8((c - 55 * d - 136 * e) >> 8);
    const std::uint32_t b = clamp8((c + 541 * d) >> 8);
    return 0xff000000u | r << 16 | g << 8 | b;
}

void convert_row(const std::uint8_t *y_row, const std::uint8_t *uv_row, unsigned w, std::uint32_t *out) noexcept
{
    // One chroma pair serves two pixels.
    unsigned x = 0;
    for (; x + 1 < w; x += 2)
    {
        const int d = uv_row[x] - 128, e = uv_row[x + 1] - 128;
        const int rv = 459 * e, gv = -55 * d - 136 * e, bv = 541 * d;
        const int c0 = 298 * (y_row[x] - 16) + 128, c1 = 298 * (y_row[x + 1] - 16) + 128;
        out[x] = 0xff000000u | clamp8((c0 + rv) >> 8) << 16 | clamp8((c0 + gv) >> 8) << 8 | clamp8((c0 + bv) >> 8);
        out[x + 1] =
            0xff000000u | clamp8((c1 + rv) >> 8) << 16 | clamp8((c1 + gv) >> 8) << 8 | clamp8((c1 + bv) >> 8);
    }
    if (x < w) // an odd width: the last pixel has its chroma pair to itself
        out[x] = pixel(y_row[x], uv_row[x], uv_row[x + 1]);
}

void blend_row(std::uint32_t *row, const std::uint32_t *overlay_rgba, unsigned n) noexcept
{
    for (unsigned x = 0; x < n; ++x)
        row[x] = blend_px(row[x], overlay_rgba[x]);
}

void convert_rows(const Picture &p, const Scale &s, std::uint32_t *dst, std::size_t dst_stride, unsigned y0,
                  unsigned y1, const std::uint32_t *overlay, int ov_top, int ov_bottom, std::uint32_t *tmp_src,
                  std::uint32_t *tmp_out) noexcept
{
    if (y1 > s.out_h)
        y1 = s.out_h;
    const bool same_w = s.src_w == s.out_w;
    unsigned last_sy = ~0u;
    for (unsigned y = y0; y < y1; ++y)
    {
        const unsigned sy = s.y[y];
        std::uint32_t *line = same_w ? tmp_src : tmp_out;
        if (sy != last_sy)
        {
            convert_row(p.y + static_cast<std::size_t>(sy) * p.pitch, p.uv + static_cast<std::size_t>(sy / 2) * p.pitch,
                        s.src_w, tmp_src);
            if (!same_w)
                for (unsigned x = 0; x < s.out_w; ++x)
                    tmp_out[x] = tmp_src[s.x[x]];
            last_sy = sy;
        }
        std::uint32_t *d = dst + static_cast<std::size_t>(y) * dst_stride;
        const bool blend = overlay && (static_cast<int>(y) < ov_top ||
                                       static_cast<int>(y) >= static_cast<int>(s.out_h) - ov_bottom);
        if (blend)
        {
            const std::uint32_t *o = overlay + static_cast<std::size_t>(y) * s.out_w;
            for (unsigned x = 0; x < s.out_w; ++x)
                d[x] = blend_px(line[x], o[x]);
        }
        else
            std::memcpy(d, line, std::size_t{s.out_w} * 4);
    }
}

void ui_row(const std::uint32_t *rgba, std::uint32_t *out, std::size_t n) noexcept
{
    for (std::size_t i = 0; i < n; ++i)
    {
        const std::uint32_t p = rgba[i];
        out[i] = 0xff000000u | (p & 0xff) << 16 | (p & 0xff00) | (p >> 16 & 0xff);
    }
}
} // namespace play::ps4::nv12
