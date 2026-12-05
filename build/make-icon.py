import os
from PIL import Image, ImageDraw

out_build = r"c:\KaneOS\KaneDLSS\build"
out_app = r"c:\KaneOS\KaneDLSS\app"
os.makedirs(out_build, exist_ok=True)
os.makedirs(out_app, exist_ok=True)

# Exact KaneApp / LoraStudio palette
BG = (17, 21, 29, 255)        # #11151d
RED = (255, 86, 68, 255)      # coral red stem
YELLOW = (255, 195, 0, 255)   # amber yellow top-right
CYAN = (0, 224, 245, 255)     # electric cyan bottom-right

# Render at 4x (2048x2048) for razor-sharp antialiasing, then downsample to 512x512
S = 2048
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)

# Rounded dark squircle matching KaneApp / LoraStudio padding & corner radius
pad = int(S * 0.058)
radius = int(S * 0.215)
draw.rounded_rectangle([pad, pad, S - pad, S - pad], radius=radius, fill=BG)

def pt(x, y):
    return (x * S, y * S)

# 1. Left slanted stem of the "D" (identical slant & weight to KaneApp K / LoraStudio L)
stem = [
    pt(0.230, 0.225),
    pt(0.412, 0.168),
    pt(0.346, 0.778),
    pt(0.164, 0.836),
]
draw.polygon(stem, fill=RED)

# 2. Upper angled arm of the "D" (Yellow: top bar turning cleanly down-right)
upper = [
    pt(0.456, 0.184),
    pt(0.675, 0.184),
    pt(0.838, 0.348),
    pt(0.796, 0.512),
    pt(0.614, 0.512),
    pt(0.642, 0.398),
    pt(0.562, 0.324),
    pt(0.440, 0.324),
]
draw.polygon(upper, fill=YELLOW)

# 3. Lower angled arm of the "D" (Cyan: lower curve returning cleanly to the bottom stem)
lower = [
    pt(0.606, 0.548),
    pt(0.788, 0.548),
    pt(0.742, 0.715),
    pt(0.578, 0.832),
    pt(0.386, 0.832),
    pt(0.402, 0.690),
    pt(0.518, 0.690),
    pt(0.586, 0.630),
]
draw.polygon(lower, fill=CYAN)

final = img.resize((512, 512), Image.LANCZOS)

build_png = os.path.join(out_build, "icon.png")
app_png = os.path.join(out_app, "icon.png")
build_ico = os.path.join(out_build, "icon.ico")

final.save(build_png)
final.save(app_png)
final.save(build_ico, format="ICO", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
print("LOGO_OK:", build_png, build_ico)
