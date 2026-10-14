# -*- coding: utf-8 -*-
"""
数通&布线订单报价 · 微信小程序提审截图渲染
按小程序真实设计语言还原：主色 #2563EB、页面底色 #F5F6F8、三档价（零售绿/成本黄/经销红）
输出 750×1624（iPhone X 比例，2x）
"""
import os
from PIL import Image, ImageDraw, ImageFont

W, H = 750, 1624
OUT = os.path.dirname(os.path.abspath(__file__))

# ───────── 配色 ─────────
BLUE  = (37, 99, 235)
BLUE_L= (235, 242, 255)
BG    = (245, 246, 248)
CARD  = (255, 255, 255)
TXT   = (28, 30, 36)
TXT2  = (107, 114, 128)
TXT3  = (156, 163, 175)
LINE  = (238, 240, 243)
GREEN = (22, 163, 74)
AMBER = (202, 138, 4)
RED   = (220, 38, 38)
GREY  = (199, 206, 214)
GREY2 = (232, 235, 240)
DARK  = (60, 60, 67)

# ───────── 字体 ─────────
_FC = {}
def _find():
    cands = ['/System/Library/Fonts/Hiragino Sans GB.ttc',
             '/System/Library/Fonts/STHeiti Medium.ttc',
             '/System/Library/Fonts/Supplemental/Arial Unicode.ttf']
    for p in cands:
        if os.path.exists(p):
            return p
    return None
_FONT_PATH = _find()

def F(size, bold=False):
    key = (size, bold)
    if key in _FC:
        return _FC[key]
    f = None
    if _FONT_PATH and _FONT_PATH.endswith('.ttc'):
        for idx in ((1, 0) if bold else (0, 1)):
            try:
                f = ImageFont.truetype(_FONT_PATH, size, index=idx); break
            except Exception:
                continue
    if f is None:
        try:
            f = ImageFont.truetype(_FONT_PATH, size)
        except Exception:
            f = ImageFont.load_default()
    _FC[key] = f
    return f

def tw(s, size, bold=False):
    return F(size, bold).getlength(s)

def text(d, xy, s, size, color, bold=False, anchor='lt'):
    d.text(xy, s, font=F(size, bold), fill=color, anchor=anchor)

def clip(s, size, maxw, bold=False):
    f = F(size, bold)
    if f.getlength(s) <= maxw:
        return s
    o = s
    while o and f.getlength(o + '…') > maxw:
        o = o[:-1]
    return (o + '…') if o else ''

def rr(d, box, r, fill=None, outline=None, width=2):
    d.rounded_rectangle(box, radius=r, fill=fill, outline=outline, width=width)

def chevron(d, x, y, s=11, color=TXT3, w=3):
    d.line((x - s, y - s, x + s * 0.4, y), fill=color, width=w)
    d.line((x + s * 0.4, y, x - s, y + s), fill=color, width=w)

def money(v):
    return '¥{:,.2f}'.format(v)


# ───────── 设备简笔图（代替真实商品图） ─────────
def device(d, box, kind):
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    body, edge = (206, 212, 220), (168, 176, 186)
    if kind == 'switch':
        bw, bh = w * 0.80, h * 0.32
        rr(d, (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2), 6, fill=body, outline=edge, width=2)
        n, gap = 10, bw / 10
        for i in range(n):
            px = cx - bw / 2 + gap * (i + 0.5)
            rr(d, (px - gap * 0.17, cy + bh * 0.02, px + gap * 0.17, cy + bh * 0.24), 2, fill=(140, 148, 158))
        nled = max(1, min(4, int(bw // 58)))
        step = bw / (nled + 1)
        for i in range(nled):
            px = cx + bw / 2 - step * (i + 1)
            col = BLUE if i == 0 else (150, 158, 168)
            d.ellipse((px - 4, cy - bh / 2 + 11, px + 4, cy - bh / 2 + 19), fill=col)
    elif kind == 'gateway':
        bw, bh = w * 0.74, h * 0.42
        rr(d, (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2), 10, fill=body, outline=edge, width=2)
        rr(d, (cx - bw * 0.34, cy - bh * 0.12, cx + bw * 0.34, cy + bh * 0.16), 4, fill=GREY2, outline=edge, width=2)
        for i in range(3):
            px = cx - bw * 0.28 + i * bw * 0.28
            d.ellipse((px - 6, cy + bh * 0.28, px + 6, cy + bh * 0.40), fill=GREEN)
    elif kind == 'ap':
        r = min(w, h) * 0.34
        d.ellipse((cx - r, cy - r * 0.88, cx + r, cy + r * 0.88), fill=body, outline=edge, width=2)
        d.ellipse((cx - r * 0.32, cy - r * 0.30, cx + r * 0.32, cy + r * 0.34), fill=GREY2)
        for i, k in enumerate((1.28, 1.58)):
            rad = r * k
            d.arc((cx - rad, cy - rad * 0.82, cx + rad, cy + rad * 0.82), 205, 335,
                  fill=BLUE if i == 0 else (150, 158, 168), width=4)
    elif kind == 'module':
        bw, bh = w * 0.74, h * 0.24
        rr(d, (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2), 4, fill=body, outline=edge, width=2)
        rr(d, (cx + bw / 2 - 4, cy - bh * 0.24, cx + bw / 2 + 26, cy + bh * 0.24), 3, fill=GREY2, outline=edge, width=2)
        for i in range(6):
            px = cx - bw / 2 + 18 + i * (bw - 36) / 6
            rr(d, (px - 4, cy + bh * 0.08, px + 4, cy + bh * 0.34), 2, fill=(140, 148, 158))
    elif kind == 'cable':
        r = min(w, h) * 0.32
        d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=body, outline=edge, width=3)
        d.ellipse((cx - r * 0.48, cy - r * 0.48, cx + r * 0.48, cy + r * 0.48), fill=(245, 246, 248), outline=edge, width=2)
    elif kind == 'rack':
        bw, bh = w * 0.56, h * 0.74
        rr(d, (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2), 6, fill=body, outline=edge, width=2)
        for i in range(7):
            yy = cy - bh / 2 + 18 + i * (bh - 36) / 7
            d.line((cx - bw / 2 + 12, yy, cx + bw / 2 - 12, yy), fill=(180, 187, 196), width=2)


# ───────── 手机外壳 ─────────
def status_bar(d):
    text(d, (58, 46), '17:35', 28, TXT, bold=True, anchor='lm')
    y = 46
    bx = 646
    rr(d, (bx, y - 12, bx + 46, y + 12), 6, outline=TXT, width=2)
    rr(d, (bx + 48, y - 5, bx + 52, y + 5), 2, fill=TXT)
    rr(d, (bx + 5, y - 7, bx + 38, y + 7), 3, fill=TXT)
    wx = 606
    for i, rad in enumerate((18, 12, 6)):
        d.arc((wx - rad, y - rad * 0.9 + 6, wx + rad, y + rad * 0.9 + 6), 205, 335, fill=TXT, width=3)
        if i == 2:
            d.ellipse((wx - 3, y + 4, wx + 3, y + 10), fill=TXT)
    sx = 520
    for i, hgt in enumerate((8, 12, 16, 20)):
        rr(d, (sx + i * 12, y + 10 - hgt, sx + i * 12 + 7, y + 10), 2, fill=TXT)


def capsule(d):
    x0, y0, x1, y1 = 556, 100, 730, 164
    rr(d, (x0, y0, x1, y1), 32, outline=(228, 230, 235), width=2, fill=(247, 248, 250))
    d.line(((x0 + x1) / 2, y0 + 14, (x0 + x1) / 2, y1 - 14), fill=(228, 230, 235), width=2)
    cy = (y0 + y1) / 2
    for i in range(3):
        d.ellipse((x0 + 32 + i * 20 - 5, cy - 5, x0 + 32 + i * 20 + 5, cy + 5), fill=(90, 94, 102))
    d.ellipse((x1 - 52, cy - 15, x1 - 22, cy + 15), outline=(90, 94, 102), width=3)
    d.ellipse((x1 - 44, cy - 7, x1 - 30, cy + 7), outline=(90, 94, 102), width=3)


def navbar(d, title, back=False, bg=CARD):
    d.rectangle((0, 0, W, 176), fill=bg)
    status_bar(d)
    if back:
        d.line((40, 112, 58, 96), fill=TXT, width=5)
        d.line((40, 112, 58, 128), fill=TXT, width=5)
        d.line((40, 112, 76, 112), fill=TXT, width=5)
    text(d, (W / 2, 132), title, 34, TXT, bold=True, anchor='mm')
    capsule(d)


def home_indicator(d):
    rr(d, (W / 2 - 74, H - 18, W / 2 + 74, H - 10), 5, fill=DARK)


def tabbar(d, active=0):
    y0 = H - 100
    d.rectangle((0, y0, W, H), fill=CARD)
    d.line((0, y0, W, y0), fill=LINE, width=2)
    tabs = [('产品', 'grid'), ('购物车', 'cart'), ('我的', 'user')]
    for i, (name, kind) in enumerate(tabs):
        cx = W * (2 * i + 1) / 6
        col = BLUE if i == active else TXT3
        cy = y0 + 34
        if kind == 'grid':
            for a in range(3):
                for b in range(3):
                    rr(d, (cx - 21 + b * 16, cy - 21 + a * 16, cx - 11 + b * 16, cy - 11 + a * 16), 2, fill=col)
        elif kind == 'cart':
            d.line((cx - 22, cy - 14, cx - 6, cy - 14), fill=col, width=4)
            d.line((cx - 18, cy - 14, cx - 22, cy + 16), fill=col, width=4)
            d.line((cx - 8, cy - 14, cx - 4, cy + 16), fill=col, width=4)
            d.line((cx - 24, cy + 16, cx + 4, cy + 16), fill=col, width=4)
            d.ellipse((cx - 2, cy + 20, cx + 8, cy + 30), outline=col, width=3)
            d.ellipse((cx + 12, cy + 20, cx + 22, cy + 30), outline=col, width=3)
        else:
            d.ellipse((cx - 11, cy - 22, cx + 11, cy), outline=col, width=4)
            d.arc((cx - 22, cy + 2, cx + 22, cy + 44), 180, 360, fill=col, width=4)
        text(d, (cx, y0 + 66), name, 20, col, anchor='mm')
    home_indicator(d)


def new(title, has_tab=True):
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    navbar(d, title)
    return img, d


# ───────── 商品数据 ─────────
PRODUCTS = [
    dict(model='RG-EG3250', cat='网关', kind='gateway', brand='锐捷',
         spec='多业务安全网关 · 8GE+2SFP · 带机量500',
         retail=3280, cost=2460, dealer=2180, unit='台', stock=12),
    dict(model='RG-S2910-24GT4SFP', cat='交换机', kind='switch', brand='锐捷',
         spec='24口千兆网管交换机 · 4千兆光',
         retail=1880, cost=1410, dealer=1250, unit='台', stock=26),
    dict(model='RG-AP820-A(W2)', cat='无线', kind='ap', brand='锐捷',
         spec='Wi-Fi 6 双频吸顶AP · 2.4G+5G',
         retail=1280, cost=960, dealer=850, unit='台', stock=40),
    dict(model='RG-SFP-1G-SX-MM850', cat='光模块', kind='module', brand='锐捷',
         spec='1.25G SFP 多模 850nm 550m',
         retail=380, cost=285, dealer=250, unit='个', stock=120),
]
QTY = (2, 4, 6, 10)
TOTAL = sum(p['dealer'] * q for p, q in zip(PRODUCTS, QTY))


# ═════════ 01 首页 · 产品目录 ═════════
def page_home():
    img, d = new('数通&布线订单报价')
    # 品牌横列
    y = 176
    d.rectangle((0, y, W, y + 156), fill=CARD)
    brands = [('全部', '全部品牌', '全品类目录', (37, 99, 235)),
              ('锐捷', '锐捷', '数通设备 · 企业网络', (0, 112, 192)),
              ('升威', '升威', '布线 · 弱电线缆', (90, 100, 116))]
    x = 24
    for mark, name, intro, col in brands:
        w = 216
        rr(d, (x, y + 16, x + w, y + 140), 14, fill=BLUE_L if name == '全部品牌' else GREY2, outline=LINE, width=2)
        rr(d, (x + 18, y + 34, x + 78, y + 94), 14, fill=col)
        text(d, (x + 48, y + 64), mark, 26, CARD, bold=True, anchor='mm')
        text(d, (x + 92, y + 46), name, 24, TXT, bold=True)
        text(d, (x + 92, y + 88), clip(intro, 18, w - 112), 18, TXT2)
        x += w + 16
    # 分栏
    top = 332
    bottom = H - 100
    # 左侧类别
    d.rectangle((0, top, 190, bottom), fill=(248, 249, 251))
    text(d, (24, top + 34), '产品类别', 24, TXT2, bold=True)
    cats = ['全部商品', '网关', '交换机', '无线', '光模块', '网线', '光纤跳线', '机柜', '网络工具']
    cy = top + 62
    for i, c in enumerate(cats):
        on = (i == 0)
        hh = 82
        if on:
            d.rectangle((0, cy, 190, cy + hh), fill=CARD)
            d.rectangle((0, cy, 8, cy + hh), fill=BLUE)
        text(d, (28, cy + hh / 2), c, 26, BLUE if on else TXT, bold=on, anchor='lm')
        d.line((16, cy + hh, 174, cy + hh), fill=LINE, width=2)
        cy += hh
    # 权限卡
    rr(d, (16, cy + 18, 174, cy + 150), 12, fill=BLUE_L)
    text(d, (32, cy + 58), '仅看零售价', 22, BLUE, bold=True, anchor='lm')
    text(d, (32, cy + 100), '去工程商认证', 20, BLUE, anchor='lm')
    chevron(d, 32 + tw('去工程商认证', 20) + 14, cy + 100, 6, BLUE, 3)
    # 右侧商品列表
    lx, ly = 190, top + 12
    for i, p in enumerate(PRODUCTS):
        cw = W - lx - 24
        cy0 = ly + i * 172
        rr(d, (lx + 12, cy0 + 8, lx + 12 + cw, cy0 + 164), 14, fill=CARD)
        bx = lx + 28
        rr(d, (bx, cy0 + 26, bx + 128, cy0 + 154), 10, fill=(247, 248, 250))
        device(d, (bx + 8, cy0 + 34, bx + 120, cy0 + 146), p['kind'])
        tx = bx + 148
        text(d, (tx, cy0 + 36), clip(p['model'], 26, cw - 160, True), 26, TXT, bold=True)
        text(d, (tx, cy0 + 76), clip(p['spec'], 20, cw - 160), 20, TXT2)
        # 三档价
        text(d, (tx, cy0 + 116), '零售', 18, GREEN, anchor='lm')
        text(d, (tx + 44, cy0 + 116), money(p['retail']), 26, GREEN, bold=True, anchor='lm')
        text(d, (tx + 44 + tw(money(p['retail']), 26, True) + 24, cy0 + 116), '经销 ' + money(p['dealer']), 18, RED, anchor='lm')
        text(d, (tx, cy0 + 148), '库存 ' + str(p['stock']) + ' ' + p['unit'], 18, TXT3, anchor='lm')
    tabbar(d, 0)
    return img


# ═════════ 02 商品详情 ═════════
def page_detail():
    img, d = new('商品详情', has_tab=False)
    p = PRODUCTS[1]
    # 大图
    d.rectangle((0, 176, W, 676), fill=(247, 248, 250))
    rr(d, (95, 226, 655, 626), 20, fill=CARD)
    device(d, (135, 266, 615, 586), p['kind'])
    text(d, (W / 2, 652), p['brand'] + ' · ' + p['cat'], 20, TXT3, anchor='mm')
    # 标题卡
    y = 692
    rr(d, (24, y, W - 24, y + 188), 16, fill=CARD)
    text(d, (48, y + 44), p['model'], 32, TXT, bold=True)
    text(d, (48, y + 94), clip(p['spec'], 22, W - 120), 22, TXT2)
    rr(d, (48, y + 122, 148, y + 162), 8, fill=BLUE_L)
    text(d, (98, y + 142), '锐捷', 20, BLUE, anchor='mm')
    text(d, (W - 48, y + 142), '库存 ' + str(p['stock']) + ' ' + p['unit'], 22, TXT2, anchor='rm')
    # 三档价卡
    y = 896
    rr(d, (24, y, W - 24, y + 232), 16, fill=CARD)
    text(d, (48, y + 34), '价格（按你的身份自动显示）', 22, TXT2, bold=True)
    rows = [('零售价', p['retail'], GREEN, '所有客户可见'),
            ('成本价', p['cost'], AMBER, '工程商可见'),
            ('经销价', p['dealer'], RED, '授权经销商可见')]
    ry = y + 78
    for label, val, col, note in rows:
        text(d, (48, ry + 22), label, 24, col, bold=True, anchor='lm')
        text(d, (48 + tw(label, 24, True) + 20, ry + 22), money(val), 32, col, bold=True, anchor='lm')
        text(d, (W - 48, ry + 22), note, 18, TXT3, anchor='rm')
        ry += 52
    # 参数表
    y = 1144
    rr(d, (24, y, W - 24, y + 356), 16, fill=CARD)
    text(d, (48, y + 36), '规格参数', 24, TXT, bold=True)
    specs = [('品牌', '锐捷 Ruijie'), ('类别', p['cat']), ('型号', p['model']),
             ('端口', '24×10/100/1000M电口 + 4×千兆SFP'), ('单位', p['unit'])]
    sy = y + 72
    for i, (k, v) in enumerate(specs):
        text(d, (48, sy + 22), k, 22, TXT3, anchor='lm')
        text(d, (196, sy + 22), clip(v, 22, W - 260), 22, TXT, anchor='lm')
        if i < len(specs) - 1:
            d.line((48, sy + 46, W - 48, sy + 46), fill=LINE, width=2)
        sy += 50
    # 底部操作栏
    by = H - 112
    d.rectangle((0, by, W, H), fill=CARD)
    d.line((0, by, W, by), fill=LINE, width=2)
    rr(d, (36, by + 20, 340, by + 92), 36, fill=(235, 242, 255))
    text(d, (188, by + 56), '加入购物车', 28, BLUE, bold=True, anchor='mm')
    rr(d, (372, by + 20, W - 36, by + 92), 36, fill=BLUE)
    text(d, ((372 + W - 36) / 2, by + 56), '立即下单', 28, CARD, bold=True, anchor='mm')
    home_indicator(d)
    return img


# ═════════ 03 购物车 / 报价单 ═════════
def page_cart():
    img, d = new('购物车')
    # 项目名称栏
    y = 176
    d.rectangle((0, y, W, y + 92), fill=CARD)
    rr(d, (24, y + 16, W - 24, y + 76), 30, fill=(247, 248, 250))
    text(d, (52, y + 46), '项目名称：XX科技 机房建设一期', 24, TXT, anchor='lm')
    y += 92
    # 工具行
    d.rectangle((0, y, W, y + 72), fill=CARD)
    text(d, (28, y + 36), '共 4 项 · 合计 ', 24, TXT2, anchor='lm')
    text(d, (28 + tw('共 4 项 · 合计 ', 24), y + 36), money(TOTAL), 30, RED, bold=True, anchor='lm')
    text(d, (W - 28, y + 36), '清空购物车', 22, TXT3, anchor='rm')
    y += 76
    # 清单
    cy = y + 8
    for p, qty in zip(PRODUCTS, QTY):
        hh = 168
        rr(d, (24, cy, W - 24, cy + hh - 12), 14, fill=CARD)
        rr(d, (44, cy + 18, 168, cy + 142), 10, fill=(247, 248, 250))
        device(d, (54, cy + 28, 158, cy + 132), p['kind'])
        tx = 192
        text(d, (tx, cy + 34), clip(p['model'], 26, 330, True), 26, TXT, bold=True)
        text(d, (tx, cy + 74), clip(p['spec'], 19, 340), 19, TXT2)
        text(d, (tx, cy + 118), money(p['dealer']), 26, RED, bold=True, anchor='lm')
        # 小计（右上角）
        text(d, (W - 44, cy + 48), money(p['dealer'] * qty), 24, TXT, bold=True, anchor='rm')
        # 数量步进（右下角）
        sx = W - 44 - 182
        rr(d, (sx, cy + 96, sx + 52, cy + 138), 8, fill=GREY2)
        d.line((sx + 16, cy + 117, sx + 36, cy + 117), fill=TXT2, width=4)
        text(d, (sx + 91, cy + 117), str(qty), 26, TXT, bold=True, anchor='mm')
        rr(d, (sx + 130, cy + 96, sx + 182, cy + 138), 8, fill=BLUE_L)
        text(d, (sx + 156, cy + 117), '+', 28, BLUE, anchor='mm')
        cy += hh
    # 底部结算栏
    by = H - 212
    d.rectangle((0, by, W, H - 100), fill=CARD)
    d.line((0, by, W, by), fill=LINE, width=2)
    text(d, (28, by + 58), '合计', 20, TXT2, anchor='lm')
    text(d, (28 + tw('合计', 20) + 8, by + 58), money(TOTAL), 28, RED, bold=True, anchor='lm')
    rr(d, (272, by + 22, 470, by + 94), 36, fill=(235, 242, 255))
    text(d, (371, by + 58), '存为报价单', 24, BLUE, bold=True, anchor='mm')
    rr(d, (486, by + 22, W - 28, by + 94), 36, fill=BLUE)
    text(d, ((486 + W - 28) / 2, by + 58), '提交订单', 24, CARD, bold=True, anchor='mm')
    tabbar(d, 1)
    return img


# ═════════ 04 报价单预览 ═════════
def page_quote():
    img, d = new('报价单预览', has_tab=False)
    y = 176
    rr(d, (24, y, W - 24, y + 200), 16, fill=CARD)
    text(d, (48, y + 40), 'XX科技 机房建设一期', 32, TXT, bold=True)
    text(d, (48, y + 96), '客户：XX科技有限公司', 22, TXT2)
    text(d, (48, y + 138), '制单日期：2026-10-12    有效期：30 天', 22, TXT2)
    rr(d, (W - 168, y + 34, W - 48, y + 82), 10, fill=BLUE_L)
    text(d, (W - 108, y + 58), '已生成', 22, BLUE, anchor='mm')
    y += 216
    # 表格
    rr(d, (24, y, W - 24, y + 500), 16, fill=CARD)
    cols = [('型号', 48, 240), ('数量', 300, 90), ('单位', 396, 70), ('经销价', 472, 130), ('小计', 610, 116)]
    text(d, (48, y + 34), '报价明细', 24, TXT, bold=True)
    hy = y + 76
    d.rectangle((24, hy, W - 24, hy + 60), fill=(247, 248, 250))
    for name, cx, cw in cols:
        text(d, (cx, hy + 30), name, 20, TXT2, bold=True, anchor='lm')
    ry = hy + 60
    total = 0
    for p, qty in zip(PRODUCTS, (2, 4, 6, 10)):
        sub = p['dealer'] * qty
        total += sub
        text(d, (48, ry + 30), clip(p['model'], 20, 240), 20, TXT, anchor='lm')
        text(d, (300, ry + 30), str(qty), 20, TXT, anchor='lm')
        text(d, (396, ry + 30), p['unit'], 20, TXT2, anchor='lm')
        text(d, (472, ry + 30), money(p['dealer']), 20, RED, anchor='lm')
        text(d, (610, ry + 30), money(sub), 20, TXT, bold=True, anchor='lm')
        d.line((48, ry + 58, W - 48, ry + 58), fill=LINE, width=2)
        ry += 60
    # 合计
    d.rectangle((24, ry, W - 24, ry + 84), fill=(247, 248, 250))
    text(d, (48, ry + 42), '合计（4 项）', 22, TXT, bold=True, anchor='lm')
    text(d, (W - 48, ry + 42), money(total), 32, RED, bold=True, anchor='rm')
    # 底部操作
    by = H - 112
    d.rectangle((0, by, W, H), fill=CARD)
    d.line((0, by, W, by), fill=LINE, width=2)
    rr(d, (36, by + 20, 340, by + 92), 36, fill=(235, 242, 255))
    text(d, (188, by + 56), '复制清单', 28, BLUE, bold=True, anchor='mm')
    rr(d, (372, by + 20, W - 36, by + 92), 36, fill=BLUE)
    text(d, ((372 + W - 36) / 2, by + 56), '分享给客户', 28, CARD, bold=True, anchor='mm')
    home_indicator(d)
    return img


# ═════════ 05 订单确认 ═════════
def page_order_confirm():
    img, d = new('确认订单', has_tab=False)
    y = 176
    # 地址卡
    rr(d, (24, y, W - 24, y + 176), 16, fill=CARD)
    rr(d, (48, y + 40, 96, y + 88), 24, fill=BLUE_L)
    d.ellipse((60, y + 46, 84, y + 70), outline=BLUE, width=3)
    d.ellipse((67, y + 53, 77, y + 63), fill=BLUE)
    d.polygon([(65, y + 68), (79, y + 68), (72, y + 82)], fill=BLUE)
    text(d, (120, y + 46), '张伟  138****6688', 28, TXT, bold=True)
    text(d, (120, y + 96), '广东省深圳市南山区科技园', 22, TXT2)
    text(d, (120, y + 136), 'XX大厦 A 座 12 层', 22, TXT2)
    chevron(d, W - 56, y + 90, 11, TXT3, 3)
    y += 192
    # 商品清单
    rr(d, (24, y, W - 24, y + 440), 16, fill=CARD)
    text(d, (48, y + 34), '商品清单 · 共 4 项', 24, TXT, bold=True)
    ry = y + 80
    for p, qty in zip(PRODUCTS, (2, 4, 6, 10)):
        rr(d, (48, ry, 148, ry + 72), 10, fill=(247, 248, 250))
        device(d, (58, ry + 6, 138, ry + 66), p['kind'])
        text(d, (168, ry + 22), clip(p['model'], 22, 300, True), 22, TXT, bold=True)
        text(d, (168, ry + 54), money(p['dealer']) + ' × ' + str(qty) + p['unit'], 20, TXT2)
        text(d, (W - 48, ry + 38), money(p['dealer'] * qty), 24, TXT, bold=True, anchor='rm')
        ry += 84
    y += 456
    # 金额
    rr(d, (24, y, W - 24, y + 236), 16, fill=CARD)
    items = [('商品金额', money(TOTAL)), ('运费', '到付'), ('优惠', '-¥0.00')]
    my = y + 40
    for k, v in items:
        text(d, (48, my + 18), k, 22, TXT2, anchor='lm')
        text(d, (W - 48, my + 18), v, 22, TXT, anchor='rm')
        my += 48
    d.line((48, my + 6, W - 48, my + 6), fill=LINE, width=2)
    text(d, (48, my + 46), '应付总额', 24, TXT, bold=True, anchor='lm')
    text(d, (W - 48, my + 46), money(TOTAL), 34, RED, bold=True, anchor='rm')
    # 提交栏
    by = H - 112
    d.rectangle((0, by, W, H), fill=CARD)
    d.line((0, by, W, by), fill=LINE, width=2)
    text(d, (36, by + 56), '合计 ', 24, TXT2, anchor='lm')
    text(d, (36 + tw('合计 ', 24), by + 56), money(TOTAL), 34, RED, bold=True, anchor='lm')
    rr(d, (470, by + 20, W - 36, by + 92), 36, fill=BLUE)
    text(d, ((470 + W - 36) / 2, by + 56), '提交订单', 28, CARD, bold=True, anchor='mm')
    home_indicator(d)
    return img


# ═════════ 06 订单列表 ═════════
def page_order_list():
    img, d = new('我的订单', has_tab=False)
    y = 176
    d.rectangle((0, y, W, y + 88), fill=CARD)
    tabs = ['全部', '待发货', '待收货', '已完成']
    for i, t in enumerate(tabs):
        cx = W * (2 * i + 1) / 8
        on = (i == 0)
        text(d, (cx, y + 44), t, 26, BLUE if on else TXT2, bold=on, anchor='mm')
        if on:
            rr(d, (cx - 30, y + 72, cx + 30, y + 78), 3, fill=BLUE)
    y += 100
    orders = [
        ('SO20261012001', '待发货', 4, 12460, AMBER),
        ('SO20261010018', '待收货', 2, 3860, BLUE),
        ('SO20261008006', '已完成', 6, 21680, GREEN),
    ]
    for oid, st, cnt, amt, col in orders:
        hh = 268
        rr(d, (24, y, W - 24, y + hh - 16), 16, fill=CARD)
        text(d, (48, y + 40), '单号 ' + oid, 22, TXT2, anchor='lm')
        text(d, (W - 48, y + 40), st, 24, col, bold=True, anchor='rm')
        d.line((48, y + 68, W - 48, y + 68), fill=LINE, width=2)
        # 商品缩略
        gx = 48
        for p in PRODUCTS[:3]:
            rr(d, (gx, y + 92, gx + 104, y + 196), 10, fill=(247, 248, 250))
            device(d, (gx + 8, y + 100, gx + 96, y + 188), p['kind'])
            gx += 116
        text(d, (gx + 8, y + 144), '共 ' + str(cnt) + ' 项', 22, TXT2, anchor='lm')
        text(d, (48, y + 232), '合计 ', 22, TXT2, anchor='lm')
        text(d, (48 + tw('合计 ', 22), y + 232), money(amt), 30, RED, bold=True, anchor='lm')
        rr(d, (470, y + 206, 580, y + 248), 21, outline=LINE, width=2)
        text(d, (525, y + 227), '查看详情', 22, TXT2, anchor='mm')
        rr(d, (592, y + 206, 702, y + 248), 21, fill=BLUE)
        text(d, (647, y + 227), '再来一单', 22, CARD, anchor='mm')
        y += hh
    home_indicator(d)
    return img


# ═════════ 07 我的 ═════════
def page_mine():
    img, d = new('我的')
    y = 176
    # 资料卡
    rr(d, (24, y, W - 24, y + 224), 16, fill=CARD)
    d.ellipse((52, y + 44, 172, y + 164), fill=GREY2)
    d.ellipse((76, y + 62, 148, y + 134), fill=(189, 197, 208))
    d.arc((84, y + 108, 140, y + 200), 180, 360, fill=(189, 197, 208), width=20)
    d.ellipse((140, y + 144, 176, y + 180), fill=BLUE)
    d.line((152, y + 168, 166, y + 154), fill=CARD, width=4)
    d.line((152, y + 168, 150, y + 173), fill=CARD, width=4)
    text(d, (204, y + 72), '张伟', 34, TXT, bold=True)
    rr(d, (204 + tw('张伟', 34, True) + 20, y + 46, 204 + tw('张伟', 34, True) + 140, y + 92), 10, fill=BLUE_L)
    text(d, (204 + tw('张伟', 34, True) + 80, y + 69), '工程商', 22, BLUE, anchor='mm')
    text(d, (204, y + 132), '138****6688', 24, TXT2)
    text(d, (204, y + 176), 'XX科技有限公司', 22, TXT2)
    y += 240
    # 数据卡
    rr(d, (24, y, W - 24, y + 132), 16, fill=CARD)
    for i, (num, label) in enumerate([('12', '我的订单'), ('5', '我的报价单'), ('3', '收货地址')]):
        cx = W * (2 * i + 1) / 6
        text(d, (cx, y + 48), num, 34, TXT, bold=True, anchor='mm')
        text(d, (cx, y + 96), label, 22, TXT2, anchor='mm')
    y += 148
    # 功能入口
    rr(d, (24, y, W - 24, y + 388), 16, fill=CARD)
    entries = ['工程商认证', '我的客户', '消息通知', '联系客服']
    for i, e in enumerate(entries):
        ey = y + 48 + i * 88
        text(d, (56, ey + 22), e, 26, TXT, anchor='lm')
        chevron(d, W - 64, ey + 22, 11, TXT3, 3)
        if i < len(entries) - 1:
            d.line((56, ey + 56, W - 56, ey + 56), fill=LINE, width=2)
    tabbar(d, 2)
    return img


# ═════════ 08 商品管理（管理端） ═════════
def page_admin_products():
    img, d = new('商品管理', has_tab=False)
    y = 176
    # 统计条
    d.rectangle((0, y, W, y + 96), fill=CARD)
    for i, (num, label) in enumerate([('532', '商品总数'), ('486', '已映射ERP'), ('19', '类别')]):
        cx = W * (2 * i + 1) / 6
        text(d, (cx, y + 38), num, 32, TXT, bold=True, anchor='mm')
        text(d, (cx, y + 76), label, 20, TXT2, anchor='mm')
    y += 108
    # 工具行
    rr(d, (24, y, 324, y + 76), 12, fill=CARD)
    d.ellipse((44, y + 24, 66, y + 46), outline=TXT3, width=3)
    d.line((62, y + 42, 74, y + 54), fill=TXT3, width=4)
    text(d, (90, y + 38), '搜索型号', 22, TXT3, anchor='lm')
    for i, b in enumerate(['＋新增', '批量上传', '类别管理']):
        bw = 122
        bx = 340 + i * (bw + 10)
        rr(d, (bx, y + 16, bx + bw, y + 60), 22, fill=BLUE_L)
        text(d, (bx + bw / 2, y + 38), b, 20, BLUE, anchor='mm')
    y += 92
    # 列表
    cy = y
    for p in PRODUCTS:
        hh = 156
        rr(d, (24, cy, W - 24, cy + hh - 12), 14, fill=CARD)
        rr(d, (44, cy + 16, 148, cy + 128), 10, fill=(247, 248, 250))
        device(d, (54, cy + 26, 138, cy + 118), p['kind'])
        text(d, (172, cy + 32), clip(p['model'], 24, 320, True), 24, TXT, bold=True)
        text(d, (172, cy + 72), clip(p['spec'], 19, 340), 19, TXT2)
        text(d, (172, cy + 108), money(p['dealer']) + ' / ' + money(p['cost']), 20, TXT2, anchor='lm')
        # 库存徽章
        rr(d, (W - 176, cy + 26, W - 44, cy + 66), 10, fill=(235, 247, 240))
        text(d, (W - 110, cy + 46), '库存 ' + str(p['stock']), 20, GREEN, anchor='mm')
        rr(d, (W - 176, cy + 80, W - 104, cy + 126), 12, fill=(235, 242, 255))
        text(d, (W - 140, cy + 103), '编辑', 22, BLUE, anchor='mm')
        rr(d, (W - 96, cy + 80, W - 44, cy + 126), 12, fill=(254, 240, 240))
        text(d, (W - 70, cy + 103), '删除', 22, RED, anchor='mm')
        cy += hh
    # 底部批量映射
    by = H - 112
    d.rectangle((0, by, W, H), fill=CARD)
    d.line((0, by, W, by), fill=LINE, width=2)
    rr(d, (36, by + 20, W - 36, by + 92), 36, fill=BLUE)
    text(d, (W / 2, by + 56), '批量映射 ERP 商品（46 个待映射）', 26, CARD, bold=True, anchor='mm')
    home_indicator(d)
    return img


# ───────── 主流程 ─────────
PAGES = [
    ('01_首页_产品目录.png', page_home),
    ('02_商品详情.png', page_detail),
    ('03_购物车_报价单.png', page_cart),
    ('04_报价单预览.png', page_quote),
    ('05_订单确认.png', page_order_confirm),
    ('06_我的订单.png', page_order_list),
    ('07_我的.png', page_mine),
    ('08_商品管理_管理端.png', page_admin_products),
]

def main():
    for name, fn in PAGES:
        img = fn()
        path = os.path.join(OUT, name)
        img.save(path, 'PNG', optimize=True)
        print('✔', name, img.size, os.path.getsize(path) // 1024, 'KB')

if __name__ == '__main__':
    main()
