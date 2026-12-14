"""Generates the app icons in web/icons/ (run: .venv\\Scripts\\python tools\\make_icons.py)."""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "web" / "icons"
OUT.mkdir(exist_ok=True)
BG = (17, 17, 17, 255)
TRACK = (46, 46, 46, 255)
RING = (55, 138, 221, 255)    # #378ADD
DOT = (239, 239, 239, 255)


def draw(size: int, content_scale: float, rounded: bool) -> Image.Image:
    ss = 4  # supersample for smooth edges
    S = size * ss
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if rounded:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=BG)
    else:
        d.rectangle([0, 0, S, S], fill=BG)
    r = S * 0.5 * content_scale
    c = S / 2
    w = int(r * 0.22)
    box = [c - r + w / 2, c - r + w / 2, c + r - w / 2, c + r - w / 2]
    # gauge: 270° track opening at the bottom, 62% filled
    import math
    rr = r - w  # PIL draws the stroke inward from the box edge, so its centre line is here

    def cap(ang, color):
        a = math.radians(ang)
        x, y = c + rr * math.cos(a), c + rr * math.sin(a)
        d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=color)

    d.arc(box, start=135, end=405, fill=TRACK, width=w)
    cap(405, TRACK)
    d.arc(box, start=135, end=135 + 270 * 0.62, fill=RING, width=w)
    cap(135, RING)
    cap(135 + 270 * 0.62, RING)
    # centre dot
    dr = r * 0.16
    d.ellipse([c - dr, c - dr, c + dr, c + dr], fill=DOT)
    return img.resize((size, size), Image.LANCZOS)


draw(192, 0.62, True).save(OUT / "icon-192.png")
draw(512, 0.62, True).save(OUT / "icon-512.png")
draw(512, 0.46, False).save(OUT / "maskable-512.png")   # content inside the 80% safe zone
draw(180, 0.58, False).convert("RGB").save(OUT / "apple-touch-180.png")
draw(96, 0.62, True).save(OUT / "shortcut-96.png")
print("icons written to", OUT)
