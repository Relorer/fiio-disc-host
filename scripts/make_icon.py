"""Generates app/icon.png for fiio-disc-transferer (160x160, like the
podcasts app icon). Draws a blue rounded tile with white upload/download
arrows, supersampled 4x for smooth edges."""
from PIL import Image, ImageDraw

SIZE = 160
SS = 4
S = SIZE * SS

img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# Rounded tile with a vertical blue gradient (matches the FiiO stock blue).
top = (0x2A, 0xA8, 0xFF)
bottom = (0x08, 0x7E, 0xE0)
radius = int(34 * SS)
mask = Image.new("L", (S, S), 0)
md = ImageDraw.Draw(mask)
md.rounded_rectangle((0, 0, S - 1, S - 1), radius=radius, fill=255)
for y in range(S):
    t = y / (S - 1)
    color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)) + (255,)
    d.line((0, y, S, y), fill=color)
img.putalpha(mask)
d = ImageDraw.Draw(img)

white = (245, 250, 255, 255)


def draw_arrow_at(down, dx):
    w = int(30 * SS)        # shaft width
    head_w = int(74 * SS)   # head width
    head_h = int(40 * SS)   # head height
    shaft_h = int(64 * SS)  # shaft length
    total_h = head_h + shaft_h
    cx = S // 2 + dx
    y0 = (S - total_h) // 2
    if down:
        d.rounded_rectangle((cx - w // 2, y0, cx + w // 2, y0 + shaft_h),
                            radius=int(8 * SS), fill=white)
        d.polygon([(cx - head_w // 2, y0 + shaft_h - int(6 * SS)),
                   (cx + head_w // 2, y0 + shaft_h - int(6 * SS)),
                   (cx, y0 + total_h)], fill=white)
    else:
        d.rounded_rectangle((cx - w // 2, y0 + head_h, cx + w // 2, y0 + total_h),
                            radius=int(8 * SS), fill=white)
        d.polygon([(cx - head_w // 2, y0 + head_h + int(6 * SS)),
                   (cx + head_w // 2, y0 + head_h + int(6 * SS)),
                   (cx, y0)], fill=white)


# Two arrows side by side: download on the left, upload on the right.
gap = int(52 * SS)
draw_arrow_at(True, -gap // 2)
draw_arrow_at(False, gap // 2)

# Small rounded dots in the top corners hint at "scan the QR code".
dot = int(7 * SS)
for fx, fy in ((0.15, 0.15), (0.85, 0.15)):
    x, y = int(S * fx), int(S * fy)
    d.rounded_rectangle((x - dot, y - dot, x + dot, y + dot),
                        radius=int(2 * SS), fill=(255, 255, 255, 150))

img = img.resize((SIZE, SIZE), Image.LANCZOS)
img.save("app/icon.png")
print("wrote app/icon.png", img.size)