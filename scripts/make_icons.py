#!/usr/bin/env python3
"""Generate KaiClaw icons: three orange claw slashes on a dark rounded square.
Drawn at 4x and downscaled for smooth edges. Requires Pillow (dev-only)."""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / "kaiclaw" / "icons"
SS = 4  # supersample factor


def draw(size):
    s = size * SS
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.20),
                        fill=(13, 15, 18, 255))
    # Three tapered claw slashes, leaning right, longest in the middle.
    slashes = [  # (x_center, top_y, bottom_y, half_width) as fractions
        (0.30, 0.24, 0.72, 0.055),
        (0.50, 0.16, 0.84, 0.065),
        (0.70, 0.24, 0.72, 0.055),
    ]
    lean = 0.10
    colors = [(255, 122, 26), (255, 150, 40), (255, 122, 26)]
    for (cx, top, bottom, hw), color in zip(slashes, colors):
        points = [
            ((cx - hw + lean) * s, top * s),
            ((cx + hw + lean) * s, top * s),
            ((cx + hw * 0.25) * s, bottom * s),
            ((cx - hw * 0.25) * s, bottom * s),
        ]
        d.polygon(points, fill=color + (255,))
    return img.resize((size, size), Image.LANCZOS)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (56, 84, 112):
        path = OUT / ("icon-%d.png" % size)
        draw(size).save(path)
        print("wrote", path)


if __name__ == "__main__":
    main()
