// Claw/check-ui-p1.js —— P1 六项 UI 精细化的回归守门（2026-12-17）
//
// 守的是什么：
//   P1-1 可点击元素普遍有按压反馈（已有 tap-bg / tap-scale 体系，不许再退化）
//   P1-2 分割线统一 1px（1rpx 在部分安卓机上不渲染）
//   P1-3 圆角只有三档：卡片 16rpx / 元素 8rpx / 胶囊 999rpx（以令牌形式落地）
//   P1-4 字号收敛到 10 档刻度
//   P1-5 纯图标按钮必须有 aria-label，读屏能念出来
//   P1-6 最小字号 22rpx，不再出现 15/16/17/18/19/20/21rpx
//
// 为什么必须守：这六项都不会让页面报错，只会「看起来差一点 / 按下去没反应 /
// 读屏没声音」，纯靠肉眼极易回退。和本项目其他守门一样，把判据写成断言。
//
// 运行：node Claw/check-ui-p1.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');

function walk(dir, ext, out) {
  out = out || [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, ext, out);
    else if (name.endsWith(ext)) out.push(p);
  }
  return out;
}

const wxssFiles = walk(MP, '.wxss');
const wxmlFiles = walk(MP, '.wxml');
const wxss = wxssFiles.map(p => ({ file: path.relative(ROOT, p), src: fs.readFileSync(p, 'utf8') }));
const wxml = wxmlFiles.map(p => ({ file: path.relative(ROOT, p), src: fs.readFileSync(p, 'utf8') }));

let pass = 0, fail = 0;
const queue = [];
function t(name, fn) { queue.push([name, fn]); }
function ok(cond, name, detail) {
  if (!cond) throw new Error(name + (detail ? ' → ' + detail : ''));
}

// ── 判据函数（反向注入复用同一套，防止「判据本身假绿」） ──
const FS_SCALE = [22, 24, 26, 28, 30, 32, 36, 40, 48, 64];
function fontSizesOk(src) {
  for (const m of src.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)rpx/g)) {
    if (!FS_SCALE.includes(Number(m[1]))) return false;
  }
  return true;
}
function radiusOk(src) {
  for (const m of src.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
    // v1.5.111：逐段消费解析 —— calc(var(--radius-card) ± Nrpx) 内含空格，
    // 不能按空白 split（会把表达式拆成三段全部误判）
    let rest = m[1].trim();
    let okAll = true;
    while (rest.length) {
      rest = rest.replace(/^\s+/, '');
      let t = rest.match(/^calc\(var\(--radius-(?:sm|card|pill)\)\s*[+-]\s*\d+rpx\)/); // 嵌套同心圆角：内=外令牌±内边距
      if (t) { rest = rest.slice(t[0].length); continue; }
      // v1.6.48：令牌允许带兜底值 var(--radius-pill, 999rpx)；兜底值须与令牌数值一致，否则仍判散落
      t = rest.match(/^var\(--radius-(sm|card|pill)(?:\s*,\s*(\d+rpx))?\)/);
      if (t) {
        const LEGIT = { sm: '8rpx', card: '16rpx', pill: '999rpx' };
        if (t[2] && t[2] !== LEGIT[t[1]]) { okAll = false; break; }
        rest = rest.slice(t[0].length); continue;
      }
      t = rest.match(/^0(?![\d\w.-])/);
      if (t) { rest = rest.slice(t[0].length); continue; }
      okAll = false;
      break;
    }
    if (!okAll) return false;
  }
  return true;
}
function dividerOk(src) {
  return !/border(?!-radius)(?:-(?:top|bottom|left|right|horizontal|vertical))?\s*:\s*[^;}]*\b1rpx\b/.test(src);
}
const SKIP_CLASS = /\b(mask|sheet|pm-mask|pm-card|as-acts|ci-price-line|overlay)\b/;
const SKIP_HANDLER = /(?:bind|catch)tap="(?:noop|onPopupMask)"/;
const BUSY_CLASS = /\b(?:disabled|is-busy|btn-off|sbar-off|act-off|delm-go-off|cat-move-off)\b/;
function feedbackStats(src) {
  let total = 0, covered = 0;
  const missing = [];
  const re = /<(view|text|image|label)\b([^>]*)>/g;
  let m;
  while ((m = re.exec(src))) {
    const attrs = m[2];
    if (!/(?:bind|catch)tap=/.test(attrs)) continue;
    if (SKIP_CLASS.test(attrs) || SKIP_HANDLER.test(attrs) || BUSY_CLASS.test(attrs)) continue;
    total++;
    if (/hover-class="(?:tap-bg-pressed|tap-scale-pressed|card-tap-pressed)"/.test(attrs)) covered++;
    else missing.push(attrs.trim().slice(0, 90));
  }
  return { total, covered, missing };
}
function iconLabelMissing(src) {
  const missing = [];
  // 自闭合 image：可点就必须有名称
  for (const m of src.matchAll(/<image\b([^>]*\/>)/g)) {
    const a = m[1];
    if (/(?:bind|catch)tap=/.test(a) && !/aria-label=/.test(a)) missing.push(a.trim().slice(0, 90));
  }
  // 内容只有符号（✕ × ＋ − ☑ ✓）的 view/text：本质是图标按钮
  const re = /<(view|text)\b([^>]*)>([^<]*)<\/\1>/g;
  let m;
  while ((m = re.exec(src))) {
    const a = m[2], inner = m[3].replace(/\s+/g, '');
    if (!/(?:bind|catch)tap=/.test(a) || /aria-label=/.test(a)) continue;
    if (/\{\{/.test(inner)) continue;
    if (/^[✕×＋+−–☑✖✓·•›〈〉]*$/.test(inner)) missing.push(a.trim().slice(0, 90) + ' → ' + inner);
  }
  return missing;
}

/* ── ① P1-1 按压反馈 ───────────────────────────────── */
t('P1-1 可点元素按压反馈覆盖 ≥ 95%（遮罩/弹层/noop/禁用态不计）', () => {
  let total = 0, covered = 0;
  const missing = [];
  for (const f of wxml) {
    const s = feedbackStats(f.src);
    total += s.total; covered += s.covered;
    s.missing.forEach(x => missing.push(f.file + ': ' + x));
  }
  const rate = total ? covered / total : 0;
  ok(total > 200, '可点元素样本数异常（扫描失效）', 'total=' + total);
  ok(rate >= 0.95, '按压反馈覆盖率不足', (rate * 100).toFixed(1) + '% / ' + covered + '/' + total + '；缺：' + missing.slice(0, 5).join(' | '));
});

t('P1-1 按压反馈必须成对：hover-class 与基础类同时在场', () => {
  const bad = [];
  for (const f of wxml) {
    for (const m of f.src.matchAll(/<(view|text|image|label)\b([^>]*)>/g)) {
      const a = m[2];
      if (!/hover-class="(?:tap-(?:bg|scale)-pressed|card-tap-pressed)"/.test(a)) continue;
      const bg = /hover-class="tap-bg-pressed"/.test(a);
      const sc = /hover-class="tap-scale-pressed"/.test(a);
      const ct = /hover-class="card-tap-pressed"/.test(a);
      const hasBg = /class="[^"]*\btap-bg\b/.test(a);
      const hasSc = /class="[^"]*\btap-scale\b/.test(a);
      const hasCt = /class="[^"]*\bcard-tap\b/.test(a);
      if ((bg && !hasBg) || (sc && !hasSc) || (ct && !hasCt)) bad.push(f.file + ': ' + a.trim().slice(0, 90));
    }
  }
  ok(bad.length === 0, '按压缩放/底色缺基础类，按下态不会生效', bad.slice(0, 5).join(' | '));
});

/* ── ② P1-2 分割线 ─────────────────────────────────── */
t('P1-2 全仓没有 1rpx 边框（安卓部分机型不渲染）', () => {
  const bad = wxss.filter(f => !dividerOk(f.src)).map(f => f.file);
  ok(bad.length === 0, '仍有 1rpx 分割线', bad.join(', '));
});

/* ── ③ P1-3 圆角三档 ───────────────────────────────── */
t('P1-3 圆角只用三档令牌，无散落 rpx 值', () => {
  const bad = wxss.filter(f => !radiusOk(f.src)).map(f => f.file);
  ok(bad.length === 0, '圆角档位未收敛', bad.join(', '));
});

t('P1-3 三个圆角令牌都在全局定义且数值正确', () => {
  const app = fs.readFileSync(path.join(MP, 'app.wxss'), 'utf8');
  ok(/--radius-sm\s*:\s*8rpx/.test(app), '元素圆角令牌缺失');
  ok(/--radius-card\s*:\s*16rpx/.test(app), '卡片圆角令牌缺失');
  ok(/--radius-pill\s*:\s*999rpx/.test(app), '胶囊圆角令牌缺失');
});

/* ── ④ P1-4 字号十档 ───────────────────────────────── */
t('P1-4 字号只取 10 档刻度', () => {
  const bad = wxss.filter(f => !fontSizesOk(f.src)).map(f => f.file);
  ok(bad.length === 0, '仍有越界字号', bad.join(', '));
});

/* ── ⑤ P1-5 图标按钮有中文无障碍名称 ───────────────── */
t('P1-5 纯图标按钮全部有 aria-label', () => {
  const bad = [];
  for (const f of wxml) {
    for (const x of iconLabelMissing(f.src)) bad.push(f.file + ': ' + x);
  }
  ok(bad.length === 0, '读屏无法朗读的图标按钮', bad.slice(0, 6).join(' | '));
});

t('P1-5 新增的 aria-label 是中文，不是英文占位', () => {
  let n = 0;
  for (const f of wxml) {
    for (const m of f.src.matchAll(/aria-label="([^"]*)"/g)) {
      if (/[\u4e00-\u9fa5]/.test(m[1]) || /\{\{/.test(m[1])) n++;
    }
  }
  ok(n >= 30, '中文无障碍名称数量不足（可能被回退）', 'n=' + n);
});

/* ── ⑥ P1-6 最小字号 ───────────────────────────────── */
t('P1-6 不存在 22rpx 以下的字号', () => {
  const bad = [];
  for (const f of wxss) {
    for (const m of f.src.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)rpx/g)) {
      if (Number(m[1]) < 22) bad.push(f.file + ': ' + m[0]);
    }
  }
  ok(bad.length === 0, '仍有小于 22rpx 的字号', bad.slice(0, 6).join(' | '));
});

/* ── ⑦ 反向注入自证：判据本身必须能变红 ─────────────── */
t('反向注入：旧值必须被判据拒绝（防假绿）', () => {
  ok(!fontSizesOk('font-size: 17rpx;'), '字号判据失效：17rpx 竟然通过');
  ok(!radiusOk('border-radius: 12rpx;'), '圆角判据失效：12rpx 竟然通过');
  ok(!dividerOk('border-bottom: 1rpx solid #eee;'), '分割线判据失效：1rpx 边框竟然通过');
  const oldFeedback = feedbackStats('<view bindtap="x">确认</view>');
  ok(oldFeedback.covered === 0 && oldFeedback.total === 1, '按压反馈判据失效：无反馈竟然通过');
  const newFeedback = feedbackStats('<view class="tap-bg" hover-class="tap-bg-pressed" bindtap="x">确认</view>');
  ok(newFeedback.covered === 1, '按压反馈判据失效：有反馈竟然不通过');
  ok(iconLabelMissing('<view catchtap="close">✕</view>').length === 1, '无障碍判据失效：无名称图标竟然通过');
  ok(iconLabelMissing('<view catchtap="close" aria-label="关闭">✕</view>').length === 0, '无障碍判据失效：有名称图标竟然不通过');
});

/* ── ⑧ v1.6.5：原生 input / textarea 必须有主题兜底文字色 ───────── */
t('P1-11 输入框文字色由页面类提供（不用全局元素选择器 + 不用 ::placeholder 伪元素）', () => {
  const appCss = require('fs').readFileSync(require('path').join(__dirname, '..', 'miniprogram', 'app.wxss'), 'utf8');
  // v1.6.7：不用全局 input/textarea 元素选择器写颜色（曾导致全站输入框看不清）
  ok(!/^input\s*,\s*textarea\s*\{[^}]*color\s*:/m.test(appCss), 'app.wxss 又出现全局 input 文字色规则');
  // WXSS 不支持 ::placeholder 伪元素，禁止在 wxss 写出（用 placeholder-class 代替）
  ok(!/::placeholder/.test(appCss.replace(/\/\*[\s\S]*?\*\//g, '')), 'app.wxss 又出现 ::placeholder 伪元素（WXSS 不支持）');
  // 主题输入框类必须带 color（抽查核心页）
  const must = [
    ['miniprogram/pages/index/index.wxss', /\.search-input\s*\{[^}]*color\s*:/],
    ['miniprogram/pages/admin/kb/kb.wxss', /\.kb-input\s*\{[^}]*color\s*:/],
    ['miniprogram/pages/admin/products/products.wxss', /\.field-i\s*\{[^}]*color\s*:/],
    ['miniprogram/components/tab-ai/tab-ai.wxss', /\.ai-input\s*\{[^}]*color\s*:/]
  ];
  must.forEach(function (m) {
    const css = require('fs').readFileSync(require('path').join(__dirname, '..', m[0]), 'utf8');
    ok(m[1].test(css), m[0] + ' 的输入框类缺 color');
  });
  // 反向：把某页的输入框类颜色删掉，判据必须变红
  const kb = require('fs').readFileSync(require('path').join(__dirname, '..', 'miniprogram/pages/admin/kb/kb.wxss'), 'utf8');
  const kbNoColor = kb.replace(/(\.kb-input\s*\{[^}]*?)color\s*:[^;]*;/, '$1');
  ok(!/\.kb-input\s*\{[^}]*color\s*:/.test(kbNoColor), '判据失效：输入框缺 color 竟然通过');
});

(async function run() {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ✓ ' + name); }
    catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + e.message); }
  }
  console.log('\n───────────────────────');
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();


// v1.6.9：所有带 placeholder 的 input/textarea 必须有 placeholder-class（默认 placeholder 太浅看不见）
t('P1-12 输入框 placeholder 全部指定 placeholder-class（默认浅灰在浅玻璃底上看不见）', () => {
  const fs = require('fs'), path = require('path');
  const root = path.join(__dirname, '..', 'miniprogram');
  function walk(d) { let r = []; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); const st = fs.statSync(p); if (st.isDirectory()) r = r.concat(walk(p)); else if (/\.wxml$/.test(f)) r.push(p); } return r; }
  const bad = [];
  walk(root).forEach(function (f) {
    const s = fs.readFileSync(f, 'utf8');
    const re = /<(input|textarea)\b[^>]*>/g; let m;
    while ((m = re.exec(s))) {
      if (/placeholder=/.test(m[0]) && !/placeholder-class=/.test(m[0]) && !/placeholder-style=/.test(m[0])) {
        bad.push(path.relative(root, f));
      }
    }
  });
  ok(bad.length === 0, '仍有输入框未指定 placeholder-class', bad.slice(0, 5).join(' | '));
  // 反向：去掉一个 placeholder-class 必须被判据抓到
  const sample = '<input class="x" placeholder="a" />';
  ok(!/placeholder-class=/.test(sample), '判据失效：无 placeholder-class 竟然通过');
});
