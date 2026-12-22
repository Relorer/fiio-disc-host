"""Generates app/icon.png for fiio-disc-transferer (160x160).

Same composition as the podcasts app icon: a black backdrop with two
overlapping rounded tiles and a rim light — but in light yellow and with
the transfer glyph (download + upload arrows) instead of the broadcast
mark. Supersampled 4x for smooth edges.
"""
from PIL import Image, ImageDraw, ImageFilter

SIZE = 160
SS = 4
S = SIZE * SS

img = Image.new("RGBA", (S, S), (0, 0, 0, 255))


def tile_layer(bounds, radius, colors, rotate=0.0, rim=None):
    """Renders one rounded tile with a vertical gradient, returns RGBA.
    "rim" is an optional (color, alpha) bright inner stroke drawn before
    rotation so it follows the tile."""
    top, bottom = colors
    x0, y0, x1, y1 = [v * SS for v in bounds]
    w, h = x1 - x0, y1 - y0
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1),
                                           radius=radius * SS, fill=255)
    for y in range(h):
        t = y / max(1, h - 1)
        color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)) + (255,)
        d.line((0, y, w, y), fill=color)
    layer.putalpha(mask)
    if rim:
        color, alpha = rim
        stroke = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        sd = ImageDraw.Draw(stroke)
        sd.rounded_rectangle((SS, SS, w - 1 - SS, h - 1 - SS),
                             radius=(radius - 1) * SS,
                             outline=color + (alpha,), width=int(1.5 * SS))
        stroke.putalpha(Image.composite(stroke.getchannel("A"),
                                        Image.new("L", (w, h), 0), mask))
        layer.alpha_composite(stroke)
    if rotate:
        layer = layer.rotate(rotate, resample=Image.BICUBIC, expand=True)
    return layer


def paste_shadow(base, bounds, radius, offset, blur, opacity=140):
    x0, y0, x1, y1 = [v * SS for v in bounds]
    w, h = x1 - x0, y1 - y0
    shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(shadow)
    d.rounded_rectangle((x0 + offset[0], y0 + offset[1],
                         x1 + offset[0], y1 + offset[1]),
                        radius=radius * SS, fill=(0, 0, 0, opacity))
    shadow = shadow.filter(ImageFilter.GaussianBlur(blur * SS))
    base.alpha_composite(shadow)


def rim(base, bounds, radius, color, alpha):
    """Bright inner stroke along the tile edge (cheap rim light)."""
    x0, y0, x1, y1 = [v * SS for v in bounds]
    w, h = x1 - x0, y1 - y0
    stroke = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(stroke)
    d.rounded_rectangle((SS, SS, w - 1 - SS, h - 1 - SS),
                        radius=(radius - 1) * SS,
                        outline=color + (alpha,), width=int(1.5 * SS))
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1),
                                           radius=radius * SS, fill=255)
    stroke.putalpha(Image.composite(stroke.getchannel("A"), Image.new("L", (w, h), 0), mask))
    base.alpha_composite(stroke, (x0, y0))


# Back tile: rotated, peeking out at the top right (like the podcasts icon).
back = tile_layer((44, 12, 152, 120), 24, ((0xFF, 0xD9, 0x4F), (0xE9, 0xA9, 0x00)),
                  rotate=15, rim=((0xFF, 0xE9, 0x8A), 170))
img.alpha_composite(back, (0, 0))

# Front tile with a soft drop shadow.
paste_shadow(img, (10, 40, 118, 148), 24, (3, 5), 5)
front = tile_layer((10, 40, 118, 148), 24, ((0xFF, 0xE2, 0x6B), (0xF4, 0xB4, 0x00)))
img.alpha_composite(front, (10 * SS, 40 * SS))
rim(img, (10, 40, 118, 148), 24, (0xFF, 0xEF, 0xA8), 200)

# Transfer glyph: download arrow left, upload arrow right, white on yellow.
d = ImageDraw.Draw(img)
ink = (0xFF, 0xFF, 0xFF, 255)


def draw_arrow_at(down, cx):
    w = int(9 * SS)        # shaft width
    head_w = int(24 * SS)  # head width
    head_h = int(13 * SS)  # head height
    shaft_h = int(20 * SS)  # shaft length
    total_h = head_h + shaft_h
    y0 = 94 * SS - total_h // 2
    if down:
        d.rounded_rectangle((cx - w // 2, y0, cx + w // 2, y0 + shaft_h),
                            radius=int(2.5 * SS), fill=ink)
        d.polygon([(cx - head_w // 2, y0 + shaft_h - int(2 * SS)),
                   (cx + head_w // 2, y0 + shaft_h - int(2 * SS)),
                   (cx, y0 + total_h)], fill=ink)
    else:
        d.rounded_rectangle((cx - w // 2, y0 + head_h, cx + w // 2, y0 + total_h),
                            radius=int(2.5 * SS), fill=ink)
        d.polygon([(cx - head_w // 2, y0 + head_h + int(2 * SS)),
                   (cx + head_w // 2, y0 + head_h + int(2 * SS)),
                   (cx, y0)], fill=ink)


gap = int(30 * SS)
draw_arrow_at(True, 64 * SS - gap // 2)
draw_arrow_at(False, 64 * SS + gap // 2)

img = img.resize((SIZE, SIZE), Image.LANCZOS)
img.save("app/icon.png")
print("wrote app/icon.png", img.size)