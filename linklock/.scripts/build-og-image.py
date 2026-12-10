"""Build og-image.png (1200x630) and apple-touch-icon.png (180x180) for LinkLock.

Run from the repo root or this directory; output is written to the parent
folder (work/linklock/).
"""
from io import BytesIO
from pathlib import Path

import cairosvg
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
OUT_DIR = HERE.parent

BG = (246, 247, 249)        # --bg     #f6f7f9
INK = (26, 31, 43)          # --ink    #1a1f2b
INK_SOFT = (71, 80, 99)     # --ink-soft #475063
ACCENT = (26, 86, 219)      # --accent #1a56db

# Lucide "link" icon (24x24 viewBox). Kept inline so the build has no asset dep.
LUCIDE_LINK_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
</svg>"""


def load_font(size, bold=False):
    candidates = (
        "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
        "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    )
    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except (OSError, IOError):
            continue
    return ImageFont.load_default()


def draw_link_icon(img: Image.Image, cx: int, cy: int, size: int, color):
    """Render the Lucide link icon via cairosvg and composite at (cx, cy)."""
    hex_color = "#{:02x}{:02x}{:02x}".format(*color[:3])
    svg = LUCIDE_LINK_SVG.format(color=hex_color).encode("utf-8")
    png = cairosvg.svg2png(bytestring=svg, output_width=size, output_height=size)
    icon = Image.open(BytesIO(png)).convert("RGBA")
    img.paste(icon, (cx - size // 2, cy - size // 2), icon)


def draw_padlock(img: Image.Image, d: ImageDraw.ImageDraw, cx: int, cy: int,
                 scale: float, lock_color, inner_color):
    """Padlock with a Lucide link icon in the body. Overall height ~ 380*scale."""
    body_w = int(280 * scale)
    body_h = int(220 * scale)
    body_x0 = cx - body_w // 2
    body_y0 = cy - body_h // 2 + int(40 * scale)
    body_x1 = body_x0 + body_w
    body_y1 = body_y0 + body_h
    d.rounded_rectangle(
        (body_x0, body_y0, body_x1, body_y1),
        radius=int(26 * scale), fill=lock_color,
    )

    # Shackle: thick top-half arc with vertical legs reaching down into body
    shackle_w = int(190 * scale)
    shackle_h = int(190 * scale)
    shackle_thickness = int(38 * scale)
    shackle_x0 = cx - shackle_w // 2
    shackle_y0 = body_y0 - shackle_h + int(shackle_thickness // 2)
    shackle_x1 = shackle_x0 + shackle_w
    shackle_y1 = shackle_y0 + shackle_h
    d.arc(
        (shackle_x0, shackle_y0, shackle_x1, shackle_y1),
        start=180, end=360, fill=lock_color, width=shackle_thickness,
    )
    leg_top = shackle_y0 + shackle_h // 2
    leg_overlap = int(8 * scale)
    d.rectangle(
        (shackle_x0, leg_top, shackle_x0 + shackle_thickness, body_y0 + leg_overlap),
        fill=lock_color,
    )
    d.rectangle(
        (shackle_x1 - shackle_thickness, leg_top, shackle_x1, body_y0 + leg_overlap),
        fill=lock_color,
    )

    # Lucide link icon in the body, centered on the body. Lucide's path extents
    # occupy ~70% of the 24-unit viewBox, so request a slightly larger box than
    # the visible chain to keep usable body padding.
    link_size = int(200 * scale)
    link_cx = cx
    link_cy = body_y0 + body_h // 2
    draw_link_icon(img, link_cx, link_cy, link_size, inner_color)


def build_og_image():
    W, H = 1200, 630
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    d.rectangle((0, H - 8, W, H), fill=ACCENT)

    draw_padlock(img, d, cx=260, cy=H // 2, scale=1.0,
                 lock_color=ACCENT, inner_color=BG)

    text_x = 520
    font_title = load_font(140, bold=True)
    font_sub = load_font(44, bold=False)
    font_foot = load_font(26, bold=False)

    d.text((text_x, 170), "LinkLock", fill=INK, font=font_title)
    d.text((text_x, 340), "One-time encrypted", fill=INK_SOFT, font=font_sub)
    d.text((text_x, 392), "password sharing", fill=INK_SOFT, font=font_sub)
    d.text((text_x, 490), "Encrypted in browser  \u2022  Burned after first reveal",
           fill=INK_SOFT, font=font_foot)

    out = OUT_DIR / "og-image.png"
    img.save(out, "PNG", optimize=True)
    print(f"wrote {out} ({out.stat().st_size} bytes)")


def build_apple_touch_icon():
    S = 180
    img = Image.new("RGB", (S, S), ACCENT)
    d = ImageDraw.Draw(img)
    draw_padlock(img, d, cx=S // 2, cy=S // 2, scale=0.42,
                 lock_color=(255, 255, 255), inner_color=ACCENT)
    out = OUT_DIR / "apple-touch-icon.png"
    img.save(out, "PNG", optimize=True)
    print(f"wrote {out} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    build_og_image()
    build_apple_touch_icon()
