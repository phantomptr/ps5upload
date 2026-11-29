//! Play Rooms: a game's cover as a "blur code", a few bytes that describe a blurry version of the
//! picture, for the card in the public Rooms list (the hub's `art` card field and `/rooms/art`,
//! PROTOCOL.md). The viewer's page draws the blur from the code with its own decoder
//! (`client/src/lib/room/roomArt.ts`); no picture ever travels.
//!
//! The code is 24 bytes (32 base64url characters):
//!
//! | Bytes | What |
//! |---|---|
//! | 0 | the format, 1 |
//! | 1-3 | the average colour as Y, Cb, Cr (full range, 0-255) |
//! | 4 | how strong the detail is: luminance in the high 4 bits, colour in the low 4; step `s` means the largest detail value is `(s + 1) * 8` levels |
//! | 5-14 | 20 luminance details, 4 bits each |
//! | 15-23 | 9 Cb details, then 9 Cr details, 4 bits each |
//!
//! The picture is first averaged down to 32 x 32 cells. A "detail" is one low-frequency cosine
//! component of that grid (a DCT-II coefficient): for luminance those with `kx + ky` from 1 to 5,
//! for the two colour channels from 1 to 3, in rows (`ky` outer, `kx` inner). Each is stored as
//! `q + 8` with `q` from -7 to 7, meaning `q / 7` of the largest value.
//!
//! Everything here is integer arithmetic with a fixed cosine table, so the same picture gives
//! the same code on every computer: everyone hosting the same game sends the same code, and the
//! hub's id for it (a hash of the code) is shared.

use base64::Engine as _;

/// The grid the picture is averaged to, and the size a code decodes to.
pub(crate) const GRID: usize = 32;
/// A code's length in bytes.
pub(crate) const CODE_BYTES: usize = 24;
const FORMAT: u8 = 1;
/// Detail kept for luminance and for colour: components with `kx + ky` up to this.
const LUMA_ORDER: usize = 5;
const CHROMA_ORDER: usize = 3;
/// The widest and tallest picture taken (a cover is 512 x 512).
const MAX_SIDE: u32 = 4096;
/// One level in the fixed-point scale of the sums (the cosine table's 4096, twice).
const ONE: i64 = 1 << 24;

/// `round(4096 * cos(pi * (2x + 1) * k / 64))` for k in 0..6, x in 0..32.
#[rustfmt::skip]
const COS: [[i32; GRID]; 6] = [
    [4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096],
    [4091, 4052, 3973, 3857, 3703, 3513, 3290, 3035, 2751, 2440, 2106, 1751, 1380, 995, 601, 201, -201, -601, -995, -1380, -1751, -2106, -2440, -2751, -3035, -3290, -3513, -3703, -3857, -3973, -4052, -4091],
    [4076, 3920, 3612, 3166, 2598, 1931, 1189, 401, -401, -1189, -1931, -2598, -3166, -3612, -3920, -4076, -4076, -3920, -3612, -3166, -2598, -1931, -1189, -401, 401, 1189, 1931, 2598, 3166, 3612, 3920, 4076],
    [4052, 3703, 3035, 2106, 995, -201, -1380, -2440, -3290, -3857, -4091, -3973, -3513, -2751, -1751, -601, 601, 1751, 2751, 3513, 3973, 4091, 3857, 3290, 2440, 1380, 201, -995, -2106, -3035, -3703, -4052],
    [4017, 3406, 2276, 799, -799, -2276, -3406, -4017, -4017, -3406, -2276, -799, 799, 2276, 3406, 4017, 4017, 3406, 2276, 799, -799, -2276, -3406, -4017, -4017, -3406, -2276, -799, 799, 2276, 3406, 4017],
    [3973, 3035, 1380, -601, -2440, -3703, -4091, -3513, -2106, -201, 1751, 3290, 4052, 3857, 2751, 995, -995, -2751, -3857, -4052, -3290, -1751, 201, 2106, 3513, 4091, 3703, 2440, 601, -1380, -3035, -3973],
];

/// The components kept for `order`, in the order they are stored.
fn components(order: usize) -> impl Iterator<Item = (usize, usize)> {
    (0..=order).flat_map(move |ky| {
        (0..=order - ky)
            .filter(move |kx| kx + ky > 0)
            .map(move |kx| (kx, ky))
    })
}

/// The picture averaged to the grid, as Y, Cb, Cr planes (0-255). Transparent pixels count as
/// black.
fn planes(w: usize, h: usize, rgba: &[u8]) -> [[i64; GRID * GRID]; 3] {
    let mut out = [[0i64; GRID * GRID]; 3];
    for cy in 0..GRID {
        let y0 = cy * h / GRID;
        let y1 = ((cy + 1) * h / GRID).max(y0 + 1);
        for cx in 0..GRID {
            let x0 = cx * w / GRID;
            let x1 = ((cx + 1) * w / GRID).max(x0 + 1);
            let mut sum = [0u64; 3];
            for y in y0..y1 {
                let row = &rgba[(y * w + x0) * 4..(y * w + x1) * 4];
                for px in row.as_chunks::<4>().0 {
                    let a = u64::from(px[3]);
                    sum[0] += u64::from(px[0]) * a;
                    sum[1] += u64::from(px[1]) * a;
                    sum[2] += u64::from(px[2]) * a;
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u64 * 255;
            let [r, g, b] = sum.map(|s| ((s + n / 2) / n) as i64);
            let i = cy * GRID + cx;
            out[0][i] = (77 * r + 150 * g + 29 * b + 128) >> 8;
            out[1][i] = (((-43 * r - 85 * g + 128 * b + 128) >> 8) + 128).clamp(0, 255);
            out[2][i] = (((128 * r - 107 * g - 21 * b + 128) >> 8) + 128).clamp(0, 255);
        }
    }
    out
}

/// The sum of a plane against one cosine component (in units of [`ONE`] per level and cell).
fn project(plane: &[i64; GRID * GRID], kx: usize, ky: usize) -> i64 {
    let mut sum = 0i64;
    for y in 0..GRID {
        let mut row = 0i64;
        for x in 0..GRID {
            row += plane[y * GRID + x] * i64::from(COS[kx][x]);
        }
        sum += row * i64::from(COS[ky][y]);
    }
    sum
}

/// A plane's average level and its details (each in [`ONE`]s of a level).
fn analyse(plane: &[i64; GRID * GRID], order: usize) -> (u8, Vec<i64>) {
    let cells = (GRID * GRID) as i64;
    let dc = (project(plane, 0, 0) + cells * ONE / 2) / (cells * ONE);
    let ac = components(order)
        .map(|(kx, ky)| {
            let twice = if kx > 0 { 2 } else { 1 } * if ky > 0 { 2 } else { 1 };
            project(plane, kx, ky) * twice / cells
        })
        .collect();
    (dc.clamp(0, 255) as u8, ac)
}

/// The smallest step whose range holds every value (15 at most: larger values are cut).
fn step_for(values: &[i64]) -> u8 {
    let max = values.iter().map(|v| v.abs()).max().unwrap_or(0);
    let unit = 8 * ONE;
    ((max + unit - 1) / unit).clamp(1, 16) as u8 - 1
}

/// One detail as stored: `q + 8`, `q` from -7 to 7 (half away from zero).
fn quantise(v: i64, step: u8) -> u8 {
    let range = (i64::from(step) + 1) * 8 * ONE;
    let q = (v * 14 + v.signum() * range) / (2 * range);
    (q.clamp(-7, 7) + 8) as u8
}

/// The blur code of an RGBA picture (`rgba` is `w * h * 4` bytes). None for an empty or
/// oversized picture.
pub(crate) fn encode_rgba(w: u32, h: u32, rgba: &[u8]) -> Option<[u8; CODE_BYTES]> {
    if w == 0 || h == 0 || w > MAX_SIDE || h > MAX_SIDE {
        return None;
    }
    let (w, h) = (w as usize, h as usize);
    if rgba.len() != w * h * 4 {
        return None;
    }
    let [y, cb, cr] = planes(w, h, rgba);
    let (y_dc, y_ac) = analyse(&y, LUMA_ORDER);
    let (cb_dc, cb_ac) = analyse(&cb, CHROMA_ORDER);
    let (cr_dc, cr_ac) = analyse(&cr, CHROMA_ORDER);
    let y_step = step_for(&y_ac);
    let c_step = step_for(&cb_ac).max(step_for(&cr_ac));
    let mut out = [0u8; CODE_BYTES];
    out[0] = FORMAT;
    out[1] = y_dc;
    out[2] = cb_dc;
    out[3] = cr_dc;
    out[4] = y_step << 4 | c_step;
    let nibbles = y_ac
        .iter()
        .map(|v| quantise(*v, y_step))
        .chain(cb_ac.iter().chain(&cr_ac).map(|v| quantise(*v, c_step)));
    for (i, n) in nibbles.enumerate() {
        out[5 + i / 2] |= if i.is_multiple_of(2) { n << 4 } else { n };
    }
    Some(out)
}

/// The blur code of a cover file (PNG or JPEG), as the card carries it: 32 base64url characters.
/// None when it does not decode.
pub(crate) fn code_for_image(bytes: &[u8]) -> Option<String> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().ok()?.to_rgba8();
    let code = encode_rgba(img.width(), img.height(), img.as_raw())?;
    Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(code))
}

// ── Which code a room's card carries ────────────────────────────────────────────────────────────

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// A title whose cover gave no code (none on the console, or it could not be read just now) is
/// tried again after this long.
const RETRY_AFTER: Duration = Duration::from_secs(10 * 60);
/// Titles remembered (a host changes game now and then; this is far more than one evening's).
const MEMO_MAX: usize = 64;

/// What is known about each title's code: worked out once per title, off the room's own task.
#[derive(Default)]
pub(crate) struct Memo {
    known: HashMap<String, (Option<String>, Instant)>,
    pending: Option<String>,
}

/// What to do for a title now.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Want {
    /// Its code (None: no cover, for now).
    Known(Option<String>),
    /// Work it out (the caller starts that, then calls [`Memo::done`]); no code until then.
    Fetch,
}

impl Memo {
    pub(crate) fn want(&mut self, key: &str, now: Instant) -> Want {
        match self.known.get(key) {
            Some((Some(code), _)) => return Want::Known(Some(code.clone())),
            Some((None, at)) if now.saturating_duration_since(*at) < RETRY_AFTER => {
                return Want::Known(None)
            }
            _ => {}
        }
        // One at a time: a second title waits for the first.
        if self.pending.is_some() {
            return Want::Known(None);
        }
        self.pending = Some(key.to_string());
        Want::Fetch
    }

    pub(crate) fn done(&mut self, key: &str, code: Option<String>, now: Instant) {
        if self.pending.as_deref() == Some(key) {
            self.pending = None;
        }
        if self.known.len() >= MEMO_MAX && !self.known.contains_key(key) {
            self.known.clear();
        }
        self.known.insert(key.to_string(), (code, now));
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The reference decoder: the same arithmetic as the page's (`roomArt.ts`). Any 24 bytes
    /// that start with the format byte give a 32 x 32 RGB picture; anything else gives none.
    pub(crate) fn decode(code: &[u8]) -> Option<Vec<[u8; 3]>> {
        if code.len() != CODE_BYTES || code[0] != FORMAT {
            return None;
        }
        let nibble = |i: usize| {
            let b = code[5 + i / 2];
            let n = if i.is_multiple_of(2) { b >> 4 } else { b & 15 };
            (f64::from(n) - 8.0).clamp(-7.0, 7.0) / 7.0
        };
        let y_range = f64::from((code[4] >> 4) + 1) * 8.0;
        let c_range = f64::from((code[4] & 15) + 1) * 8.0;
        let cos = |k: usize, x: usize| {
            (std::f64::consts::PI * (2 * x + 1) as f64 * k as f64 / 64.0).cos()
        };
        let luma: Vec<(usize, usize)> = components(LUMA_ORDER).collect();
        let chroma: Vec<(usize, usize)> = components(CHROMA_ORDER).collect();
        let mut out = Vec::with_capacity(GRID * GRID);
        for y in 0..GRID {
            for x in 0..GRID {
                let mut l = f64::from(code[1]);
                let mut cb = f64::from(code[2]) - 128.0;
                let mut cr = f64::from(code[3]) - 128.0;
                for (i, (kx, ky)) in luma.iter().enumerate() {
                    l += nibble(i) * y_range * cos(*kx, x) * cos(*ky, y);
                }
                for (i, (kx, ky)) in chroma.iter().enumerate() {
                    let basis = cos(*kx, x) * cos(*ky, y);
                    cb += nibble(luma.len() + i) * c_range * basis;
                    cr += nibble(luma.len() + chroma.len() + i) * c_range * basis;
                }
                let px = [
                    l + 1.402 * cr,
                    l - 0.344_136 * cb - 0.714_136 * cr,
                    l + 1.772 * cb,
                ];
                out.push(px.map(|v| v.round().clamp(0.0, 255.0) as u8));
            }
        }
        Some(out)
    }

    fn b64(code: &[u8]) -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(code)
    }

    /// A small deterministic generator (tests must not depend on the platform's randomness).
    pub(crate) struct Rng(pub u64);
    impl Rng {
        pub(crate) fn next(&mut self) -> u32 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (self.0 >> 33) as u32
        }
    }

    fn solid(w: u32, h: u32, c: [u8; 3]) -> Vec<u8> {
        (0..w * h).flat_map(|_| [c[0], c[1], c[2], 255]).collect()
    }

    /// A picture with soft shapes: a diagonal gradient between two colours and a bright blob.
    /// Whole numbers only, so it is the same picture on every computer (codes are pinned below).
    pub(crate) fn cover(w: u32, h: u32, a: [u8; 3], b: [u8; 3]) -> Vec<u8> {
        let mut out = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                let (num, den) = (i64::from(x + y), i64::from(w + h));
                let dx = i64::from(x) * 100 / i64::from(w) - 30;
                let dy = i64::from(y) * 100 / i64::from(h) - 40;
                let blob = (60 - (dx * dx + dy * dy) / 10).max(0);
                for i in 0..3 {
                    let v = (i64::from(a[i]) * (den - num) + i64::from(b[i]) * num) / den + blob;
                    out.push(v.clamp(0, 255) as u8);
                }
                out.push(255);
            }
        }
        out
    }

    fn mean(px: &[[u8; 3]]) -> [f64; 3] {
        let mut s = [0f64; 3];
        for p in px {
            for i in 0..3 {
                s[i] += f64::from(p[i]);
            }
        }
        s.map(|v| v / px.len() as f64)
    }

    fn mean_rgba(rgba: &[u8]) -> [f64; 3] {
        let mut s = [0f64; 3];
        for p in rgba.as_chunks::<4>().0 {
            for i in 0..3 {
                s[i] += f64::from(p[i]);
            }
        }
        s.map(|v| v / (rgba.len() / 4) as f64)
    }

    #[test]
    fn the_cosine_table_is_the_cosine() {
        for (k, row) in COS.iter().enumerate() {
            for (x, v) in row.iter().enumerate() {
                let want =
                    4096.0 * (std::f64::consts::PI * (2 * x + 1) as f64 * k as f64 / 64.0).cos();
                assert!((f64::from(*v) - want).abs() <= 0.5001, "k={k} x={x}");
            }
        }
        assert_eq!(components(LUMA_ORDER).count(), 20);
        assert_eq!(components(CHROMA_ORDER).count(), 9);
        // 5 bytes of header and 38 half-bytes.
        assert_eq!(5 + (20 + 9 + 9) / 2, CODE_BYTES);
    }

    #[test]
    fn a_flat_picture_decodes_to_its_colour() {
        for c in [
            [0, 0, 0],
            [255, 255, 255],
            [200, 30, 40],
            [10, 120, 240],
            [128, 128, 128],
        ] {
            let code = encode_rgba(64, 64, &solid(64, 64, c)).unwrap();
            // No detail at all: every stored value is the middle one.
            assert_eq!(code[4], 0);
            assert!(code[5..].iter().all(|b| *b == 0x88), "{code:?}");
            let px = decode(&code).unwrap();
            assert_eq!(px.len(), GRID * GRID);
            for p in &px {
                for i in 0..3 {
                    assert!(
                        (i32::from(p[i]) - i32::from(c[i])).abs() <= 3,
                        "{c:?} -> {p:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_decoded_picture_keeps_the_average_colour_and_the_shape() {
        for (w, h, a, b) in [
            (512, 512, [220, 40, 30], [20, 30, 160]),
            (512, 512, [10, 10, 10], [250, 240, 200]),
            (256, 256, [30, 160, 90], [200, 200, 40]),
            (300, 200, [90, 20, 140], [240, 150, 60]),
            (33, 47, [0, 90, 200], [255, 255, 255]),
            (7, 5, [200, 100, 0], [0, 100, 200]),
            (1, 1, [12, 200, 99], [12, 200, 99]),
        ] {
            let img = cover(w, h, a, b);
            let code = encode_rgba(w, h, &img).unwrap();
            assert_eq!(code[0], FORMAT);
            let px = decode(&code).unwrap();
            let (got, want) = (mean(&px), mean_rgba(&img));
            for i in 0..3 {
                assert!(
                    (got[i] - want[i]).abs() <= 6.0,
                    "{w}x{h}: average {got:?}, wanted {want:?}"
                );
            }
            // The shape too: the top left is nearer the first colour than the bottom right is.
            if w >= 32 && h >= 32 {
                let d = |p: [u8; 3], c: [u8; 3]| -> i32 {
                    (0..3)
                        .map(|i| (i32::from(p[i]) - i32::from(c[i])).abs())
                        .sum()
                };
                let (tl, br) = (px[GRID + 1], px[GRID * GRID - GRID - 2]);
                assert!(d(tl, a) < d(br, a), "{w}x{h}: {tl:?} {br:?}");
                assert!(d(br, b) < d(tl, b), "{w}x{h}: {tl:?} {br:?}");
            }
        }
    }

    #[test]
    fn the_same_picture_gives_the_same_code_and_another_gives_another() {
        let a = cover(512, 512, [220, 40, 30], [20, 30, 160]);
        let b = cover(512, 512, [30, 160, 90], [200, 200, 40]);
        let ca = encode_rgba(512, 512, &a).unwrap();
        assert_eq!(ca, encode_rgba(512, 512, &a.clone()).unwrap());
        assert_ne!(ca, encode_rgba(512, 512, &b).unwrap());
        // Pinned: the page's decoder is tested against these same codes (roomArt.test.ts), and a
        // change here would give every game a new code (and id) on the hub.
        assert_eq!(b64(&ca), "AUmQpiLXZ4yXd2abdpmZKHKIiH6J6IiJ");
        assert_eq!(
            b64(&encode_rgba(512, 512, &b).unwrap()),
            "AZlRaRFXRoOXZ1SsVZmZ6J6IiJKHKIiH"
        );
        assert_eq!(
            b64(&encode_rgba(64, 64, &solid(64, 64, [200, 30, 40])).unwrap()),
            "AVJo1ACIiIiIiIiIiIiIiIiIiIiIiIiI"
        );
        assert_eq!(b64(&ca).len(), 32);
    }

    #[test]
    fn a_cover_file_gives_a_code_and_rubbish_gives_none() {
        let rgba = cover(512, 512, [220, 40, 30], [20, 30, 160]);
        let img = image::RgbaImage::from_raw(512, 512, rgba.clone()).unwrap();
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let code = code_for_image(&png).unwrap();
        assert_eq!(code, b64(&encode_rgba(512, 512, &rgba).unwrap()));
        assert!(ps5upload_hub::rooms::valid_art(&code));
        assert!(code.len() <= 48);
        assert_eq!(code_for_image(&png), Some(code));
        assert_eq!(code_for_image(b""), None);
        assert_eq!(code_for_image(b"not a picture"), None);
        assert_eq!(code_for_image(&png[..png.len() / 2]), None);
        // Sizes that are no picture.
        assert_eq!(encode_rgba(0, 4, &[]), None);
        assert_eq!(encode_rgba(4, 4, &[0; 8]), None);
        assert_eq!(encode_rgba(5000, 1, &vec![0; 20_000]), None);
    }

    #[test]
    fn noise_and_extremes_stay_in_range() {
        let mut r = Rng(7);
        for (w, h) in [(32u32, 32u32), (64, 64), (100, 3), (3, 100)] {
            let img: Vec<u8> = (0..w * h * 4).map(|_| r.next() as u8).collect();
            let code = encode_rgba(w, h, &img).unwrap();
            assert!(decode(&code).is_some());
        }
        // The harshest picture: black and white halves, then a checkerboard.
        let mut half = solid(64, 64, [0, 0, 0]);
        for y in 0..64usize {
            for x in 32..64usize {
                half[(y * 64 + x) * 4..(y * 64 + x) * 4 + 3].copy_from_slice(&[255, 255, 255]);
            }
        }
        let code = encode_rgba(64, 64, &half).unwrap();
        let px = decode(&code).unwrap();
        assert!(
            px[GRID * 16 + 2][0] < 90 && px[GRID * 16 + 29][0] > 165,
            "{px:?}"
        );
    }

    #[test]
    fn the_decoder_takes_any_bytes() {
        let mut r = Rng(42);
        for len in 0..=36usize {
            for _ in 0..50 {
                let mut code: Vec<u8> = (0..len).map(|_| r.next() as u8).collect();
                assert_eq!(
                    decode(&code).is_some(),
                    len == CODE_BYTES && code[0] == FORMAT
                );
                if len == CODE_BYTES {
                    code[0] = FORMAT;
                    assert_eq!(decode(&code).unwrap().len(), GRID * GRID);
                }
            }
        }
        assert!(decode(&[0xFF; CODE_BYTES]).is_none());
        let mut all = [0xFFu8; CODE_BYTES];
        all[0] = FORMAT;
        assert!(decode(&all).is_some());
        let mut none = [0u8; CODE_BYTES];
        none[0] = FORMAT;
        assert!(decode(&none).is_some());
    }

    #[test]
    fn a_titles_code_is_worked_out_once_and_a_miss_is_tried_again_later() {
        let t0 = Instant::now();
        let mut m = Memo::default();
        assert_eq!(m.want("c\0PPSA00001", t0), Want::Fetch);
        // Being worked out: no code yet, and no second fetch (of this or another title).
        assert_eq!(m.want("c\0PPSA00001", t0), Want::Known(None));
        assert_eq!(m.want("c\0PPSA00002", t0), Want::Known(None));
        m.done("c\0PPSA00001", Some("CODE".into()), t0);
        assert_eq!(m.want("c\0PPSA00001", t0), Want::Known(Some("CODE".into())));
        assert_eq!(
            m.want("c\0PPSA00001", t0 + Duration::from_secs(86_400)),
            Want::Known(Some("CODE".into()))
        );
        // No cover: not asked again for a while, then once more.
        assert_eq!(m.want("c\0PPSA00002", t0), Want::Fetch);
        m.done("c\0PPSA00002", None, t0);
        assert_eq!(
            m.want("c\0PPSA00002", t0 + Duration::from_secs(60)),
            Want::Known(None)
        );
        assert_eq!(m.want("c\0PPSA00002", t0 + RETRY_AFTER), Want::Fetch);
        m.done("c\0PPSA00002", Some("LATER".into()), t0 + RETRY_AFTER);
        // Bounded.
        for i in 0..500 {
            let k = format!("c\0CUSA{i:05}");
            assert_eq!(m.want(&k, t0), Want::Fetch);
            m.done(&k, None, t0);
        }
        assert!(m.known.len() <= MEMO_MAX);
    }
}
