// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): NV12 to the PS4 screen's A8R8G8B8 (nv12.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "nv12.hpp"

#include <cstring>
#if defined(__SSE4_1__)
#include <smmintrin.h>
#endif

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

void convert_row_scalar(const std::uint8_t *y_row, const std::uint8_t *uv_row, unsigned w,
                        std::uint32_t *out) noexcept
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

#if defined(__SSE4_1__)
// Eight pixels (four chroma pairs) a step, in 32-bit lanes: the same integer formula as the scalar
// path, so the same bytes. pmaddwd does the products: a lane holding (d, e) as two int16 times
// (kd, ke) gives kd*d + ke*e; a lane holding y-16 (sign-extended) times (298, 0) gives 298*(y-16).
// Shifts are arithmetic as in the scalar path; packssdw then packuswb clamp to 0..255 (the sums
// shifted stay within -290..507, so packssdw never saturates).
inline __m128i load8(const std::uint8_t *p) noexcept
{
    return _mm_loadl_epi64(reinterpret_cast<const __m128i *>(p));
}

void convert_row(const std::uint8_t *y_row, const std::uint8_t *uv_row, unsigned w, std::uint32_t *out) noexcept
{
    const __m128i k16 = _mm_set1_epi16(16), k128 = _mm_set1_epi16(128), round = _mm_set1_epi32(128);
    const __m128i ky = _mm_setr_epi16(298, 0, 298, 0, 298, 0, 298, 0);
    const __m128i kr = _mm_setr_epi16(0, 459, 0, 459, 0, 459, 0, 459);
    const __m128i kg = _mm_setr_epi16(-55, -136, -55, -136, -55, -136, -55, -136);
    const __m128i kb = _mm_setr_epi16(541, 0, 541, 0, 541, 0, 541, 0);
    const __m128i alpha = _mm_set1_epi8(static_cast<char>(0xff));
    unsigned x = 0;
    for (; x + 8 <= w; x += 8)
    {
        const __m128i y16 = _mm_sub_epi16(_mm_cvtepu8_epi16(load8(y_row + x)), k16);
        // (u-128, v-128) for the four pairs, one pair a 32-bit lane
        const __m128i de = _mm_sub_epi16(_mm_cvtepu8_epi16(load8(uv_row + x)), k128);
        const __m128i de_lo = _mm_shuffle_epi32(de, _MM_SHUFFLE(1, 1, 0, 0)); // pixels 0-3
        const __m128i de_hi = _mm_shuffle_epi32(de, _MM_SHUFFLE(3, 3, 2, 2)); // pixels 4-7
        const __m128i c_lo = _mm_add_epi32(_mm_madd_epi16(_mm_cvtepi16_epi32(y16), ky), round);
        const __m128i c_hi = _mm_add_epi32(_mm_madd_epi16(_mm_cvtepi16_epi32(_mm_srli_si128(y16, 8)), ky), round);
        const __m128i r = _mm_packs_epi32(_mm_srai_epi32(_mm_add_epi32(c_lo, _mm_madd_epi16(de_lo, kr)), 8),
                                          _mm_srai_epi32(_mm_add_epi32(c_hi, _mm_madd_epi16(de_hi, kr)), 8));
        const __m128i g = _mm_packs_epi32(_mm_srai_epi32(_mm_add_epi32(c_lo, _mm_madd_epi16(de_lo, kg)), 8),
                                          _mm_srai_epi32(_mm_add_epi32(c_hi, _mm_madd_epi16(de_hi, kg)), 8));
        const __m128i b = _mm_packs_epi32(_mm_srai_epi32(_mm_add_epi32(c_lo, _mm_madd_epi16(de_lo, kb)), 8),
                                          _mm_srai_epi32(_mm_add_epi32(c_hi, _mm_madd_epi16(de_hi, kb)), 8));
        const __m128i r8 = _mm_packus_epi16(r, r), g8 = _mm_packus_epi16(g, g), b8 = _mm_packus_epi16(b, b);
        // bytes B,G,R,A a pixel (0xAARRGGBB)
        const __m128i bg = _mm_unpacklo_epi8(b8, g8), ra = _mm_unpacklo_epi8(r8, alpha);
        _mm_storeu_si128(reinterpret_cast<__m128i *>(out + x), _mm_unpacklo_epi16(bg, ra));
        _mm_storeu_si128(reinterpret_cast<__m128i *>(out + x + 4), _mm_unpackhi_epi16(bg, ra));
    }
    if (x < w)
        convert_row_scalar(y_row + x, uv_row + x, w - x, out + x);
}

const char *row_path() noexcept
{
    return "sse4.1";
}
#else
void convert_row(const std::uint8_t *y_row, const std::uint8_t *uv_row, unsigned w, std::uint32_t *out) noexcept
{
    convert_row_scalar(y_row, uv_row, w, out);
}

const char *row_path() noexcept
{
    return "scalar";
}
#endif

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
