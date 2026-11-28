#!/usr/bin/env python3
"""Regenerates desktop/build/icon.png and desktop/build/icon.ico (#113) from desktop/art/companion-source.png.

The source is the companion on a flat cream square. This script keys the cream out (soft alpha on the edge only, so the
white eye highlights stay opaque), crops tightly to the companion, centres it in a square with a small margin and writes
a transparent 512px PNG plus an .ico with 16/24/32/48/64/128/256 images, each resized from the same artwork.
Needs Pillow and numpy:  python3 desktop/scripts/make-icons.py
"""
import os
import numpy as np
from PIL import Image, ImageFilter

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
SRC = os.path.join(ROOT, 'art', 'companion-source.png')
OUT_PNG = os.path.join(ROOT, 'build', 'icon.png')
OUT_ICO = os.path.join(ROOT, 'build', 'icon.ico')
SIZES = [16, 24, 32, 48, 64, 128, 256]
MARGIN = 0.03  # of the square, each side


def flood(candidate):
    # the part of the boolean mask connected to the top-left corner (4-connected, grown until stable)
    reach = np.zeros_like(candidate)
    reach[0, 0] = candidate[0, 0]
    while True:
        grown = reach.copy()
        grown[1:, :] |= reach[:-1, :]; grown[:-1, :] |= reach[1:, :]
        grown[:, 1:] |= reach[:, :-1]; grown[:, :-1] |= reach[:, 1:]
        grown &= candidate
        if (grown == reach).all():
            return reach
        reach = grown


def key_out(rgb):
    bg = rgb[0, 0].astype(float)
    dist = np.linalg.norm(rgb.astype(float) - bg, axis=2)
    outside = dist < 6
    # only the background connected to the corner counts as outside 
    outside = flood(outside)
    near = np.array(Image.fromarray((outside * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(7))) > 0
    # edge pixels blend bg with the body colour: alpha from the distance to bg, relative to the typical body contrast
    ref = np.linalg.norm(np.array([255, 179, 138], float) - bg)
    alpha = np.where(outside, 0.0, np.where(near, np.clip(dist / ref, 0, 1), 1.0))
    alpha = np.where(near & ~outside & (dist < 6), 0.0, alpha)
    a = np.clip(alpha, 1e-3, 1)[..., None]
    fg = np.clip(bg + (rgb.astype(float) - bg) / a, 0, 255)
    fg = np.where((near & ~outside)[..., None], fg, rgb.astype(float))
    return np.dstack([fg, alpha * 255]).round().astype(np.uint8)


def main():
    rgba = key_out(np.array(Image.open(SRC).convert('RGB')))
    ys, xs = np.where(rgba[..., 3] > 8)
    art = Image.fromarray(rgba).crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    side = max(art.size)
    inner = round(512 * (1 - 2 * MARGIN))
    scale = inner / side
    art = art.resize((max(1, round(art.width * scale)), max(1, round(art.height * scale))), Image.LANCZOS)
    master = Image.new('RGBA', (512, 512), (0, 0, 0, 0))
    master.paste(art, ((512 - art.width) // 2, (512 - art.height) // 2))
    master.save(OUT_PNG)
    master.save(OUT_ICO, format='ICO', sizes=[(s, s) for s in SIZES])


if __name__ == '__main__':
    main()
