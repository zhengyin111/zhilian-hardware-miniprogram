// Claw/check-santa-hat.js —— 圣诞老人矢量造型守门（v1.5.156 起）
//
// 背景：用户选定方案 1「经典 Q 版招手」，圣诞老人从「几块 CSS 色块拼」换成一张内联 SVG 矢量整图。
// 本守门守的是：
//   1. WXML 里圣诞老人是单个空 view（class="xmas-deco xmas-santa"），不再残留 .santa-hat/.santa-head 等旧部件；
//   2. WXSS 里 .xmas-santa 用 base64 SVG 背景整图渲染，72×96rpx 与 viewBox 120×160 同比、原位置在 dock 右侧；
//   3. 解码后的 SVG 必须是「经典 Q 版招手」全套造型（鞋/红衣/招手手臂/黑腰带金扣/白胡子/白眉/豆豆眼/腮红/白帽檐/红帽/白绒球）；
//   4. 叠画顺序不穿模：胡子在脸后，眉毛/眼/鼻/胡须在脸前，红帽在整张脸之上，白帽檐最后画（最前）；
//   5. 白帽檐压住额头但不遮眼（帽檐下沿 ≥ 脸顶 +2，且 ≤ 眼睛上沿 -2），横向盖住整张脸；所有图形不越出 viewBox。
// 每一条都带反向注入：把对应缺陷造出来，判据必须失败。
//
// 运行：node Claw/check-santa-hat.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/custom-tab-bar/index.wxml'), 'utf8');
const wxss = fs.readFileSync(path.join(ROOT, 'miniprogram/custom-tab-bar/index.wxss'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }

function block(src, sel) {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = src.match(new RegExp('(?:^|\\n)' + esc + '\\s*\\{[^}]*\\}'));
  return m ? m[0].replace(/\/\*[\s\S]*?\*\//g, '') : '';
}
function numOf(body, prop) {
  const m = body.match(new RegExp('(?:^|[;{\\s])' + prop + ':\\s*(-?\\d+(?:\\.\\d+)?)rpx'));
  return m ? Number(m[1]) : null;
}
function attr(raw, name) {
  const m = raw.match(new RegExp('\\b' + name + '="([^"]*)"'));
  return m ? m[1] : '';
}
function nattr(raw, name) { return Number(attr(raw, name)); }
function elemsOf(svg) {
  const out = [];
  const re = /<(path|circle|ellipse|rect)\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(svg))) out.push({ tag: m[1], raw: m[0], idx: m.index });
  return out;
}

// 完整判据：传入 decode 后的 svg 文本，返回是否满足全部造型 / 叠画 / 几何约束
function svgOk(svg) {
  if (!/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 120 160">/.test(svg)) return false;
  if (!/<\/svg>$/.test(svg)) return false;
  const els = elemsOf(svg);
  if (!els.length) return false;
  const by = (pred) => els.filter(pred);

  const shoes = by(e => e.tag === 'path' && attr(e.raw, 'fill') === '#2B2F36');
  const body = by(e => e.tag === 'path' && attr(e.raw, 'fill') === '#D93025' && /^M36 94/.test(attr(e.raw, 'd')));
  const arms = by(e => e.tag === 'path' && attr(e.raw, 'stroke') === '#D93025' && attr(e.raw, 'stroke-width') === '14' && attr(e.raw, 'stroke-linecap') === 'round');
  const redHat = by(e => e.tag === 'path' && attr(e.raw, 'fill') === '#D93025' && /^M36 50/.test(attr(e.raw, 'd')));
  const beard = by(e => e.tag === 'path' && attr(e.raw, 'fill') === '#FFFFFF' && /^M36 68/.test(attr(e.raw, 'd')));
  const face = by(e => e.tag === 'ellipse' && attr(e.raw, 'fill') === '#F6C9A4' && Number(attr(e.raw, 'rx')) >= 15);
  const cheeks = by(e => e.tag === 'circle' && attr(e.raw, 'fill') === '#F28B7E');
  const brows = by(e => e.tag === 'path' && attr(e.raw, 'stroke') === '#FFFFFF' && /M47 57/.test(attr(e.raw, 'd')));
  const eyes = by(e => e.tag === 'circle' && attr(e.raw, 'fill') === '#2B2A28');
  const nose = by(e => e.tag === 'ellipse' && attr(e.raw, 'fill') === '#EC9878');
  const mustache = by(e => e.tag === 'ellipse' && attr(e.raw, 'fill') === '#FFFFFF');
  const belt = by(e => e.tag === 'rect' && attr(e.raw, 'fill') === '#2B2F36' && Number(attr(e.raw, 'width')) >= 40);
  const buckle = by(e => e.tag === 'rect' && attr(e.raw, 'fill') === '#F5B83D');
  const tassel = by(e => e.tag === 'circle' && attr(e.raw, 'fill') === '#FFFFFF');
  const brim = by(e => e.tag === 'rect' && attr(e.raw, 'fill') === '#FFFFFF');
  const hands = by(e => e.tag === 'circle' && attr(e.raw, 'fill') === '#F6C9A4');

  // ① 全套造型部件齐全（双鞋、红衣、两条红袖、两只手、黑腰带+金扣、白胡子、脸、两团腮红、白眉、两只豆豆眼、鼻子、两撇白胡须、白绒球、红帽、白帽檐）
  if (shoes.length !== 2 || body.length !== 1 || arms.length !== 2 || hands.length !== 2) return false;
  if (redHat.length !== 1 || beard.length !== 1 || face.length !== 1 || cheeks.length !== 2) return false;
  if (brows.length !== 1 || eyes.length !== 2 || nose.length !== 1 || mustache.length !== 2) return false;
  if (belt.length !== 1 || buckle.length !== 1 || tassel.length !== 1 || brim.length !== 1) return false;

  // ② 越界检查：圆 / 矩形 / 椭圆都在 120×160 画布内
  for (const e of els) {
    if (e.tag === 'circle') {
      const cx = nattr(e.raw, 'cx'), cy = nattr(e.raw, 'cy'), r = nattr(e.raw, 'r');
      if (!(cx - r >= 0 && cx + r <= 120 && cy - r >= 0 && cy + r <= 160)) return false;
    } else if (e.tag === 'rect') {
      const x = nattr(e.raw, 'x'), y = nattr(e.raw, 'y'), w = nattr(e.raw, 'width'), h = nattr(e.raw, 'height');
      if (!(x >= 0 && y >= 0 && x + w <= 120 && y + h <= 160)) return false;
    } else if (e.tag === 'ellipse' && !attr(e.raw, 'transform')) {
      const cx = nattr(e.raw, 'cx'), cy = nattr(e.raw, 'cy'), rx = nattr(e.raw, 'rx'), ry = nattr(e.raw, 'ry');
      if (!(cx - rx >= 0 && cx + rx <= 120 && cy - ry >= 0 && cy + ry <= 160)) return false;
    }
  }

  // ③ 叠画顺序（文档序越后越在上）：鞋/身/手臂 < 胡子 < 脸 < 腮红 < 白眉 < 眼 < 鼻 < 胡须 < 红帽 < 白帽檐（最前）
  const iShoe = Math.max(...shoes.map(e => e.idx));
  const iBody = body[0].idx, iArms = Math.max(...arms.map(e => e.idx));
  const iBeard = beard[0].idx, iFace = face[0].idx;
  const iCheek = Math.max(...cheeks.map(e => e.idx));
  const iBrow = brows[0].idx, iEye = Math.max(...eyes.map(e => e.idx));
  const iNose = nose[0].idx, iMust = Math.max(...mustache.map(e => e.idx));
  const iHat = redHat[0].idx, iBrim = brim[0].idx;
  if (!(iShoe < iFace && iBody < iFace && iArms < iFace)) return false;
  if (!(iBeard < iFace && iFace < iCheek && iCheek < iBrow && iBrow < iEye && iEye < iNose && iNose < iMust)) return false;
  if (!(iMust < iHat && iHat < iBrim)) return false;
  if (iBrim !== els[els.length - 1].idx) return false; // 白帽檐必须是最后画的元素

  // ④ 白帽檐几何：横向盖住整张脸；纵向压住额头但不遮眼
  const bx = nattr(brim[0].raw, 'x'), by0 = nattr(brim[0].raw, 'y');
  const bw = nattr(brim[0].raw, 'width'), bh = nattr(brim[0].raw, 'height');
  const fcx = nattr(face[0].raw, 'cx'), fcy = nattr(face[0].raw, 'cy');
  const frx = nattr(face[0].raw, 'rx'), fry = nattr(face[0].raw, 'ry');
  const brimBottom = by0 + bh;
  const faceTop = fcy - fry;
  const eyeTop = Math.min(...eyes.map(e => nattr(e.raw, 'cy') - nattr(e.raw, 'r')));
  if (!(bx <= fcx - frx && bx + bw >= fcx + frx)) return false; // 盖住脸宽
  if (!(brimBottom >= faceTop + 2)) return false;               // 帽檐压在额头，不悬空
  if (!(brimBottom <= eyeTop - 2)) return false;                // 帽檐不遮眼睛（留 ≥2 余量）
  if (!(by0 < faceTop)) return false;                           // 帽檐上沿在脸上方（真在戴帽子）
  // 招手的手在右上方、另一只手在左下侧
  const handR = hands.find(e => nattr(e.raw, 'cx') > 90);
  const handL = hands.find(e => nattr(e.raw, 'cx') < 40);
  if (!handR || !handL || !(nattr(handR.raw, 'cy') < 80 && nattr(handL.raw, 'cy') > 110)) return false;
  // 白绒球在帽子右端附近
  if (!(nattr(tassel[0].raw, 'cx') > 85 && nattr(tassel[0].raw, 'cy') < 55)) return false;
  return true;
}

function cssOk(src) {
  const S = block(src, '.xmas-santa');
  const D = block(src, '.xmas-deco');
  if (!S || !D) return false;
  const m = src.match(/\.xmas-santa\s*\{[^}]*background-image:\s*url\("data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"\)/);
  if (!m) return false;
  const svg = Buffer.from(m[1], 'base64').toString('utf8');
  if (!svgOk(svg)) return false;
  const w = numOf(S, 'width'), h = numOf(S, 'height');
  if (w !== 72 || h !== 96) return false;
  if (!/background-repeat:\s*no-repeat/.test(S) || !/background-size:\s*100%\s+100%/.test(S)) return false;
  if (!(Math.abs(w / h - 120 / 160) < 0.001)) return false;
  if (!/right:\s*6rpx/.test(S) || !/bottom:\s*calc\(22rpx \+ env\(safe-area-inset-bottom, 0rpx\)\)/.test(S)) return false;
  if (!/animation-delay:\s*1\.2s/.test(S)) return false;
  if (/\.santa-(hat|head|beard|eye|body)\b/.test(src)) return false; // 旧 CSS 部件不得回潮
  if (!/pointer-events:\s*none/.test(D)) return false;
  // v1.5.158：圣诞老人沿中线左右摇晃 —— 绕底部中心、专属 xs-santa-sway 动画，不带上下位移。
  if (!/transform-origin:\s*bottom center/.test(S)) return false;
  if (!/animation:\s*xs-santa-sway\s/.test(S)) return false;
  // keyframes 内含多个 `{...}` 帧，贪婪匹配到最外层闭合括号，不能用 [^}]* 只截到第一帧
  const sway = (src.match(/@keyframes\s+xs-santa-sway\s*\{[\s\S]*?\n\}/) || [''])[0];
  if (!/rotate\(-7deg\)/.test(sway) || !/rotate\(7deg\)/.test(sway)) return false;
  if (/translateY/.test(sway)) return false; // 左右摇摆不得夹带上下颠
  if (!/@keyframes\s+xs-bob\s*\{/.test(src)) return false; // 父级 xs-bob 仍在（圣诞树等摆件共用）
  return true;
}
function wxmlOk(src) {
  if (!/<view wx:if="\{\{xmas\}\}" class="xmas-deco xmas-santa" aria-hidden="true"><\/view>/.test(src)) return false;
  if (/\bsanta-(hat|head|beard|eye|body)\b/.test(src)) return false;
  return true;
}

// ── 正向：当前仓库必须通过 ──
ok(/<!-- 圣诞老人（v1\.5\.156）/.test(wxml), 'WXML 圣诞老人注释已标注 v1.5.156 矢量方案');
ok(wxmlOk(wxml), 'WXML 圣诞老人为单个空 view（xmas-deco xmas-santa），无旧 CSS 部件残留');
ok(cssOk(wxss), 'WXSS 圣诞老人整图 SVG：72×96rpx 与 viewBox 同比、原位置右侧、不挡点击、沿中线左右摇摆');
ok(/transform-origin:\s*bottom center/.test(block(wxss, '.xmas-santa')) && /animation:\s*xs-santa-sway/.test(block(wxss, '.xmas-santa')), 'v1.5.158 圣诞老人绕底部中心用专属 xs-santa-sway 左右摇摆');

const m = wxss.match(/\.xmas-santa\s*\{[^}]*background-image:\s*url\("data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"\)/);
const rawB64 = m ? m[1] : '';
const svg = rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '';
ok(svgOk(svg), 'SVG 为方案 1「经典 Q 版招手」全套造型，叠画不穿模，帽檐压额头不遮眼，全部图形在画布内');

// ── 旧部件不得残留 ──
ok(!/\.santa-(hat|head|beard|eye|body)\b/.test(wxss), 'WXSS 已清除旧 CSS 拼装圣诞老人（.santa-hat/.santa-head/...）');

// 用改坏的 SVG 重新编码成 wxss，验证判据能抓住缺陷
function withSvg(newSvg) {
  const b64 = Buffer.from(newSvg, 'utf8').toString('base64');
  return wxss.replace(rawB64, b64);
}
const brimRaw = (svg.match(/<rect x="32" y="44" width="61" height="13"[^>]*\/>/) || [''])[0];
const hatRaw = (svg.match(/<path d="M36 50[^>]*\/>/) || [''])[0];
const eyeR = (svg.match(/<circle cx="68\.5" cy="64" r="2\.8"[^>]*\/>/) || [''])[0];
const handR = (svg.match(/<circle cx="105" cy="66" r="8"[^>]*\/>/) || [''])[0];
ok(!!brimRaw && !!hatRaw && !!eyeR && !!handR, '（自检）反向注入定位到帽檐/红帽/眼睛/招手手');

ok(!cssOk(withSvg(svg.replace(brimRaw, ''))), '反向注入：删掉白帽檐 → 判据失败');
ok(!cssOk(withSvg(svg.replace(brimRaw, '').replace('<path d="M30 142', brimRaw + '<path d="M30 142'))), '反向注入：白帽檐挪到最底层（被脸盖住/穿模）→ 判据失败');
ok(!cssOk(withSvg(svg.replace(/<rect x="32" y="44" width="61" height="13"/, '<rect x="32" y="50" width="61" height="13"'))), '反向注入：帽檐下沉盖住眼睛 → 判据失败');
ok(!cssOk(withSvg(svg.replace(/<rect x="32" y="44" width="61" height="13"/, '<rect x="32" y="20" width="61" height="13"'))), '反向注入：帽檐上移悬空不压额头 → 判据失败');
ok(!cssOk(withSvg(svg.replace(/<rect x="32" y="44" width="61" height="13"/, '<rect x="32" y="44" width="30" height="13"'))), '反向注入：帽檐变窄盖不住脸 → 判据失败');
ok(!cssOk(withSvg(svg.replace(hatRaw, ''))), '反向注入：删掉红帽只留白帽檐 → 判据失败');
ok(!cssOk(withSvg(svg.replace(eyeR, ''))), '反向注入：少一只豆豆眼 → 判据失败');
ok(!cssOk(withSvg(svg.replace(handR, handR.replace('cx="105"', 'cx="118"')))), '反向注入：招手的手越出画布右边界 → 判据失败');
ok(!cssOk(wxss.replace(/(\.xmas-santa\s*\{[\s\S]*?)background-size:\s*100% 100%;/, '$1background-size: 80% 80%;')), '反向注入：背景不铺满（SVG 变形/留白）→ 判据失败');
// 左右摇摆判据的反向注入
ok(!cssOk(wxss.replace(/transform-origin: bottom center;/g, 'transform-origin: center;')), '反向注入：圣诞老人旋转轴改回元素中心（绕右侧上下晃）→ 判据失败');
ok(!cssOk(wxss.replace('animation: xs-santa-sway 2.6s ease-in-out infinite;', 'animation: xs-bob 2.6s ease-in-out infinite;')), '反向注入：改回上下颠的 xs-bob → 判据失败');
ok(!cssOk(wxss.replace('50%      { transform: rotate(7deg); }', '50%      { transform: translateY(-6rpx) rotate(7deg); }')), '反向注入：左右摇摆夹带上下位移 → 判据失败');
// 旧版 CSS 部件回潮
ok(!cssOk(wxss + '\n.santa-hat { position: absolute; z-index: 0; }'), '反向注入：旧 .santa-hat 部件回潮 → 判据失败');
ok(!wxmlOk(wxml.replace('class="xmas-deco xmas-santa" aria-hidden="true"></view>', 'class="xmas-deco xmas-santa" aria-hidden="true"><view class="santa-hat"></view></view>')), '反向注入：WXML 里又塞回旧帽子子节点 → 判据失败');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
