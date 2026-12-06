#!/usr/bin/env python3
# PS5Upload Play - put the console tag ("PS5" or "PS4") in the free top-right corner of a 512x512
# icon: a dark pill with a white gap around it, like the play button's. One look for the PS5 and
# PS4 apps' home-screen icons and their store covers. Deterministic (bundled font, no randomness).
#
# Usage: tag-icon.py IN.png OUT.png TAG
# SPDX-License-Identifier: GPL-3.0-or-later
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONT = Path(__file__).resolve().parents[2] / "third_party/jetbrains-mono/JetBrainsMono-Regular.ttf"


def tag_icon(img, tag):
    img = img.convert("RGB").copy()
    if img.size != (512, 512):
        img = img.resize((512, 512), Image.LANCZOS)
    dr = ImageDraw.Draw(img)
    font = ImageFont.truetype(str(FONT), 44)
    # A 2 px outline in the text's own colour reads as bold (only the regular weight is bundled).
    l, t, r, b = dr.textbbox((0, 0), tag, font=font, stroke_width=2)
    w, h = r - l, b - t
    padx, pady, gap = 18, 12, 8
    x1, y0 = 478, 34
    x0, y1 = x1 - (w + 2 * padx), y0 + h + 2 * pady
    dr.rounded_rectangle((x0 - gap, y0 - gap, x1 + gap, y1 + gap), radius=(y1 - y0) // 2 + gap, fill=(255, 255, 255))
    dr.rounded_rectangle((x0, y0, x1, y1), radius=(y1 - y0) // 2, fill=(17, 17, 17))
    dr.text((x0 + padx - l, y0 + pady - t), tag, font=font, fill=(255, 255, 255), stroke_width=2, stroke_fill=(255, 255, 255))
    return img


if __name__ == "__main__":
    src, dst, tag = sys.argv[1], sys.argv[2], sys.argv[3]
    tag_icon(Image.open(src), tag).save(dst, optimize=True)
