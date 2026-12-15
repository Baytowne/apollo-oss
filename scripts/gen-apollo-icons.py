"""Renders the approved Apollo capsule logo into every app icon.

Usage: python3 scripts/gen-apollo-icons.py   (needs Pillow; run from anywhere)

Reads concepts/apollo-juno-v1/apollo-logo-C.svg and understands exactly the shapes it uses (a rounded-square
clipPath, rects, circles, and paths made of M/L/Q/Z with an optional round-joined stroke). Anything else in
the SVG stops the script, so a changed logo cannot silently render wrong. Shapes are drawn at 4x and
downsampled for antialiasing.

Writes:
  apps/ios/Apollo/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png  1024 RGB, full bleed (iOS masks it)
  apps/desktop/assets/Apollo.ico                                             16-256 px, rounded, alpha
  apps/web/public/favicon.svg, favicon-32.png (rounded, alpha), apple-touch-icon.png (180 RGB, full bleed)
"""
import re
import shutil
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SVG = ROOT / "concepts/apollo-juno-v1/apollo-logo-C.svg"
NS = "{http://www.w3.org/2000/svg}"
SS = 4  # supersampling factor


def color(v):
    v = v.lstrip("#")
    if len(v) == 3:
        v = "".join(c * 2 for c in v)
    if not re.fullmatch(r"[0-9a-fA-F]{6}", v):
        sys.exit(f"unsupported color {v!r}")
    return tuple(int(v[i:i + 2], 16) for i in (0, 2, 4)) + (255,)


def path_points(d, scale):
    """Flattens M/L/Q/Z path data into one closed polygon."""
    tokens = re.findall(r"[MLQZmlqz]|-?\d*\.?\d+", d)
    pts, cur, i = [], (0.0, 0.0), 0
    while i < len(tokens):
        op = tokens[i]
        i += 1
        if op == "M" or op == "L":
            cur = (float(tokens[i]), float(tokens[i + 1]))
            i += 2
            pts.append(cur)
        elif op == "Q":
            c = (float(tokens[i]), float(tokens[i + 1]))
            e = (float(tokens[i + 2]), float(tokens[i + 3]))
            i += 4
            for k in range(1, 65):
                t = k / 64
                pts.append(tuple((1 - t) ** 2 * cur[j] + 2 * (1 - t) * t * c[j] + t * t * e[j] for j in (0, 1)))
            cur = e
        elif op == "Z":
            pass
        else:
            sys.exit(f"unsupported path command {op!r} in {d!r}")
    return [(x * scale, y * scale) for x, y in pts]


def render(size, rounded):
    """Returns an RGBA image of the logo at `size`; `rounded` keeps the SVG's rounded-square clip."""
    tree = ET.parse(SVG).getroot()
    vb = [float(v) for v in tree.get("viewBox").split()]
    if vb[:2] != [0, 0] or vb[2] != vb[3]:
        sys.exit("expected a square viewBox at 0 0")
    big = size * SS
    s = big / vb[2]
    art = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(art)
    clip_rx = None
    for el in tree.iter():
        tag = el.tag.replace(NS, "")
        if tag in ("svg", "defs", "g"):
            continue
        if tag == "clipPath":
            rect = el.find(NS + "rect")
            clip_rx = float(rect.get("rx", 0))
            el.clear()
            continue
        if tag == "rect" and el.get("fill") is None:  # the clipPath rect, already read
            continue
        fill = color(el.get("fill"))
        if tag == "rect":
            draw.rectangle([0, 0, float(el.get("width")) * s - 1, float(el.get("height")) * s - 1], fill=fill)
        elif tag == "circle":
            cx, cy, r = (float(el.get(k)) * s for k in ("cx", "cy", "r"))
            draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=fill)
        elif tag == "path":
            pts = path_points(el.get("d"), s)
            draw.polygon(pts, fill=fill)
            if el.get("stroke"):
                if el.get("stroke-linejoin") != "round":
                    sys.exit("only round-joined strokes are supported")
                w = float(el.get("stroke-width")) * s
                stroke = color(el.get("stroke"))
                draw.line(pts + [pts[0]], fill=stroke, width=round(w))
                for x, y in pts:  # round joins
                    draw.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=stroke)
        else:
            sys.exit(f"unsupported SVG element <{tag}>")
    if rounded and clip_rx:
        mask = Image.new("L", (big, big), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, big - 1, big - 1], radius=clip_rx * s, fill=255)
        art.putalpha(Image.composite(art.getchannel("A"), mask, mask))
    return art.resize((size, size), Image.LANCZOS)


def opaque(img):
    """Flattens onto the logo's background so the result has no alpha channel."""
    bg = Image.new("RGB", img.size, color("#121212")[:3])
    bg.paste(img, mask=img.getchannel("A"))
    return bg


def main():
    ios = ROOT / "apps/ios/Apollo/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
    opaque(render(1024, rounded=False)).save(ios, optimize=True)

    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [render(n, rounded=True) for n in sizes]
    ico = ROOT / "apps/desktop/assets/Apollo.ico"
    frames[-1].save(ico, format="ICO", sizes=[(n, n) for n in sizes], append_images=frames[:-1])

    web = ROOT / "apps/web/public"
    web.mkdir(exist_ok=True)
    shutil.copyfile(SVG, web / "favicon.svg")
    render(32, rounded=True).save(web / "favicon-32.png", optimize=True)
    opaque(render(180, rounded=False)).save(web / "apple-touch-icon.png", optimize=True)
    for p in (ios, ico, web / "favicon.svg", web / "favicon-32.png", web / "apple-touch-icon.png"):
        print("wrote", p.relative_to(ROOT))


if __name__ == "__main__":
    main()
