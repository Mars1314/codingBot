# 从桌面图标生成三处资源：桌面端窗口图标(png)、网页端 favicon(png)、打包用 ico
from PIL import Image, ImageDraw

SRC = r'C:\Users\Administrator\Desktop\包工头科技-App图标.png'
ROOT = r'C:\Users\Administrator\Desktop\codingBot'

im = Image.open(SRC).convert('RGBA')
w, h = im.size
assert w == h, (w, h)

# 圆角遮罩：4 倍超采样再缩小，避免锯齿
S = 4
mask = Image.new('L', (w * S, h * S), 0)
d = ImageDraw.Draw(mask)
radius = int(w * S * 0.20)
d.rounded_rectangle((0, 0, w * S - 1, h * S - 1), radius=radius, fill=255)
mask = mask.resize((w, h), Image.LANCZOS)

master = im.copy()
master.putalpha(mask)

import os
os.makedirs(os.path.join(ROOT, 'web', 'public'), exist_ok=True)
os.makedirs(os.path.join(ROOT, 'desktop', 'pack', 'build'), exist_ok=True)

p512 = os.path.join(ROOT, 'desktop', 'static', 'icon.png')
p256 = os.path.join(ROOT, 'web', 'public', 'icon.png')
pico = os.path.join(ROOT, 'desktop', 'pack', 'build', 'icon.ico')

master.resize((512, 512), Image.LANCZOS).save(p512, 'PNG', optimize=True)
master.resize((256, 256), Image.LANCZOS).save(p256, 'PNG', optimize=True)
master.save(pico, 'ICO', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

for p in (p512, p256, pico):
    print(p, os.path.getsize(p), 'bytes')
print('ico 内含尺寸:', Image.open(pico).info.get('sizes'))
