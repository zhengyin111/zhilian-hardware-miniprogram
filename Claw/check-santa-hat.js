// Claw/check-santa-hat.js —— 圣诞老人服装层级回归守门（v1.5.153）
//
// 守的是什么（真机反馈「圣诞老人穿模了，头在帽子前面了」）：
//   1. 帽子 .santa-hat 的 z-index 必须高于头 .santa-head 与胡子 .santa-beard，
//      否则红色帽子会被脸盖住，白帽檐只在脑袋两侧露两个白球（穿模）。
//   2. 帽子在层级提到头之上后，白帽檐（::after 向下探 6rpx）不能压住眼睛：
//      帽檐下沿须位于眼睛上沿之上 ≥2rpx；同时帽檐必须压住额头（不能悬空）。
//   3. 帽子宽度须盖住整个头顶宽度，避免两侧露头皮。
//
// 运行：node Claw/check-santa-hat.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const cssPath = path.join(ROOT, 'miniprogram/custom-tab-bar/index.wxss');
const css = fs.readFileSync(cssPath, 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }

function block(src, sel) {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(esc + '\\s*\\{[^}]*\\}');
  const m = src.match(re);
  return m ? m[0].replace(/\/\*[\s\S]*?\*\//g, '') : '';
}
function numOf(body, prop) {
  const m = body.match(new RegExp('(?:^|[;{\\s])' + prop + ':\\s*(-?\\d+(?:\\.\\d+)?)rpx'));
  return m ? Number(m[1]) : null;
}
function zOf(body) {
  const m = body.match(/z-index:\s*(-?\d+)/);
  return m ? Number(m[1]) : null;
}

function santaOk(src) {
  const H = block(src, '.santa-hat');
  const B = block(src, '.santa-hat::after');
  const HD = block(src, '.santa-head');
  const BD = block(src, '.santa-beard');
  const EY = block(src, '.santa-eye');
  if (!H || !B || !HD || !BD || !EY) return false;
  const zH = zOf(H), zHd = zOf(HD), zBd = zOf(BD);
  if (zH === null || zHd === null || zBd === null) return false;
  // ① 帽子压在头 / 胡子之上
  if (!(zH > zHd && zH > zBd)) return false;
  const hTop = numOf(H, 'top'), hH = numOf(H, 'height');
  const hLeft = numOf(H, 'left'), hW = numOf(H, 'width');
  const bBottom = numOf(B, 'bottom'), bH = numOf(B, 'height');
  const hdTop = numOf(HD, 'top'), hdLeft = numOf(HD, 'left'), hdW = numOf(HD, 'width');
  const eTop = numOf(EY, 'top');
  if ([hTop, hH, hLeft, hW, bBottom, bH, hdTop, hdLeft, hdW, eTop].some(v => v === null)) return false;
  const brimBottom = hTop + hH - bBottom;   // ::after bottom:-6rpx → 帽檐下沿（帽底再往下 6rpx）
  const eyeTop = hdTop + eTop;              // 眼睛在老人容器里的上沿
  // ② 帽檐不得盖住眼睛（留 ≥2rpx 间隙）
  if (brimBottom > eyeTop - 2) return false;
  // ③ 帽檐要压在额头上，不能悬空
  if (brimBottom < hdTop + 2) return false;
  // ④ 帽子横向盖住整个头顶
  if (hLeft > hdLeft || hLeft + hW < hdLeft + hdW) return false;
  return true;
}

ok(!!block(css, '.santa-hat') && !!block(css, '.santa-hat::after') && !!block(css, '.santa-head')
  && !!block(css, '.santa-beard') && !!block(css, '.santa-eye'), '圣诞老人样式部件齐全（帽/帽檐/头/胡/眼）');
ok(santaOk(css), '帽子在头与胡子之上，白帽檐压额头但不遮眼，且横向盖住头顶');

// 反向注入：旧版帽子在头后面
ok(!santaOk(css.replace(/(\.santa-hat\s*\{[^}]*?)z-index:\s*\d+;/, '$1z-index: 0;')), '判据失效：帽子回到头后面竟然通过');
// 反向注入：头层级反超帽子
ok(!santaOk(css.replace(/(\.santa-head\s*\{[^}]*?)z-index:\s*\d+;/, '$1z-index: 9;')), '判据失效：头压到帽子上面竟然通过');
// 反向注入：胡子层级反超帽子
ok(!santaOk(css.replace(/(\.santa-beard\s*\{[^}]*?)z-index:\s*\d+;/, '$1z-index: 8;')), '判据失效：胡子盖住帽子竟然通过');
// 反向注入：帽子下沉回 old top:2rpx，帽檐盖住眼睛
ok(!santaOk(css.replace(/(\.santa-hat\s*\{[^}]*?)top:\s*-6rpx;/, '$1top: 2rpx;')), '判据失效：帽檐下沉遮住眼睛竟然通过');
// 反向注入：帽子抬太高悬空脱离额头
ok(!santaOk(css.replace(/(\.santa-hat\s*\{[^}]*?)top:\s*-6rpx;/, '$1top: -30rpx;')), '判据失效：帽子悬空脱离额头竟然通过');
// 反向注入：帽子变窄盖不住头顶
ok(!santaOk(css.replace(/(\.santa-hat\s*\{[^}]*?)width:\s*42rpx;/, '$1width: 20rpx;')), '判据失效：帽子盖不住头顶竟然通过');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
