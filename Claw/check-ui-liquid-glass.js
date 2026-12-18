// Claw/check-ui-liquid-glass.js —— iOS 27 液态玻璃试点回归守门（2026-12-18）
//
// 本轮范围：首页 + 底部玻璃 Tab Bar 试点（小程序源码），商品卡透明度更高（0.52→0.28）。
// 守的是什么：
//   G1 玻璃令牌在 app.wxss 落地：卡片渐变更透（alpha ≤ 0.6 且收尾 ≤ 0.32）、描边高光、阴影、Tab 让位高度
//   G2 app.json tabBar.custom=true，list 三页顺序不变（旧客户端兜底）；custom-tab-bar 四件套齐全且 component:true
//   G3 自定义 Tab Bar 是玻璃胶囊：backdrop-filter 模糊 + 半透明白渐变 + 白描边 + 按压反馈 + 中文 aria-label
//   G4 三个 tab 页 onShow 同步 selected（0 产品 / 1 购物车 / 2 我的）
//   G5 自定义 tabBar 下原生角标 API 不生效 → 角标自绘（cartCount + 商品卡 cartchange + 首页/购物车刷新）
//   G6 首页：晕染底 + 内容层级 + 搜索框/库存条/品牌卡玻璃化 + 两处滚动区 tab-space 占位
//   G7 商品卡玻璃化（不用 #fff 实底）、价格语义色与行结构不动、isLowestPriceHidden 判据不动
//   G8 底部让位：购物车 footer、我的 .mine 留出胶囊高度 + 安全区
//   G9 反向注入：旧值 / 破坏后的值必须被拒（防假绿）
//
// 运行：node Claw/check-ui-liquid-glass.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');
const read = rel => fs.readFileSync(path.join(MP, rel), 'utf8');
const exists = rel => fs.existsSync(path.join(MP, rel));

let pass = 0, fail = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
function ok(cond, name, detail) {
  if (!cond) throw new Error(name + (detail ? ' → ' + detail : ''));
}

const appWxss = read('app.wxss');
const appJson = JSON.parse(read('app.json'));
const tabJs = read('custom-tab-bar/index.js');
const tabJson = JSON.parse(read('custom-tab-bar/index.json'));
const tabWxml = read('custom-tab-bar/index.wxml');
const tabWxss = read('custom-tab-bar/index.wxss');
const idxWxml = read('pages/index/index.wxml');
const idxWxss = read('pages/index/index.wxss');
const idxJs = read('pages/index/index.js');
const cartJs = read('pages/cart/cart.js');
const cartWxss = read('pages/cart/cart.wxss');
const mineJs = read('pages/mine/mine.js');
const mineWxss = read('pages/mine/mine.wxss');
const cardJs = read('components/product-card/product-card.js');
const cardWxss = read('components/product-card/product-card.wxss');

/* ── 判据函数（前向 + 反向注入复用，防判据假绿） ── */

// G1 卡片渐变必须「更透」：每个 stop alpha 在 (0, 0.6]，且最低 stop ≤ 0.32（概念稿是 0.74→0.42）
function glassCardMoreTransparent(src) {
  const m = src.match(/--glass-card\s*:\s*([^;]+);/);
  if (!m) return false;
  const alphas = [];
  for (const x of m[1].matchAll(/rgba\([^)]*,\s*([\d.]+)\)/g)) alphas.push(Number(x[1]));
  if (alphas.length < 2) return false;
  return alphas.every(a => a > 0 && a <= 0.6) && Math.min.apply(null, alphas) <= 0.32;
}

function glassTokensOk(src) {
  return glassCardMoreTransparent(src)
    && /--glass-border\s*:\s*rgba\(255,\s*255,\s*255,\s*0\.88\)/.test(src)
    && /--glass-highlight\s*:\s*inset 0 2rpx 2rpx/.test(src)
    && /--glass-shadow\s*:/.test(src)
    && /--glass-tab-space\s*:\s*calc\(\s*150rpx \+ env\(safe-area-inset-bottom/.test(src);
}

// G2 / G3 Tab Bar 配置与玻璃胶囊
function tabBarConfigOk(json) {
  const tb = json && json.tabBar;
  if (!tb || tb.custom !== true) return false;
  const paths = (tb.list || []).map(x => x.pagePath);
  return paths.join(',') === 'pages/index/index,pages/cart/cart,pages/mine/mine';
}

function glassTabBarOk(wxml, wxss, js) {
  // ⚠️ custom-tab-bar 在页面 WXML 树之外，拿不到 page 上的全局令牌 → 必须在组件内自备同值局部令牌，
  //    否则圆角/描边失效退化成直角（已实测踩过）
  const localTokens = /--radius-pill:\s*999rpx/.test(wxss)
    && /--glass-border:\s*rgba\(255,\s*255,\s*255,\s*0\.88\)/.test(wxss)
    && /--glass-highlight:\s*inset 0 2rpx 2rpx/.test(wxss);
  return localTokens
    && /gt-bar/.test(wxml)
    && /backdrop-filter:\s*blur\(22px\)/.test(wxss)
    && /-webkit-backdrop-filter:\s*blur\(22px\)/.test(wxss)
    && /linear-gradient\(180deg,\s*rgba\(255, 255, 255, 0\.72\)/.test(wxss)
    && /border:\s*2rpx solid var\(--glass-border\)/.test(wxss)
    && /border-radius:\s*var\(--radius-pill\)/.test(wxss)
    && /tap-scale/.test(wxml)
    && /hover-class="tap-scale-pressed"/.test(wxml)
    && /aria-label="\{\{item\.text\}\}"/.test(wxml)
    && /wx\.switchTab/.test(js)
    && !/border[^;]*\b1rpx\b/.test(wxss);
}

// G4 三个 tab 页 selected 同步
function selectedSynced(src, idx) {
  return new RegExp("getTabBar\\(\\)\\.setData\\(\\{\\s*selected:\\s*" + idx + "\\s*\\}\\)").test(src);
}

// G5 角标自绘
function badgeSelfDrawn(tabJs, cardJs, idxWxml, idxJs, cartJs) {
  return /cartCount\(\)/.test(tabJs)
    && /refreshBadge\s*\(/.test(tabJs)
    && /pageLifetimes/.test(tabJs)
    && /triggerEvent\('cartchange'/.test(cardJs)
    && /bind:cartchange="onCartChange"/.test(idxWxml)
    && /onCartChange\(\)[\s\S]{0,240}refreshBadge/.test(idxJs)
    && /syncTabBadge\(\)[\s\S]{0,240}refreshBadge/.test(cartJs)
    && /this\.syncTabBadge\(\)/.test(cartJs);
}

// G6 首页玻璃化
function homeGlassOk(wxml, css) {
  return /class="glass-bg"/.test(wxml)
    && /\.glass-bg\s*\{[^}]*radial-gradient/.test(css)
    && /\.glass-bg\s*\{[^}]*pointer-events:\s*none/.test(css)
    && /\.admin-for,\s*\.brand-strip,\s*\.home\s*\{[^}]*z-index:\s*1/.test(css)
    && /\.search-box\s*\{[^}]*backdrop-filter:\s*blur\(14px\)/.test(css)
    && /\.stock-bar\s*\{[^}]*border:\s*2rpx solid var\(--glass-border\)/.test(css)
    && /\.bs-item\s*\{[^}]*rgba\(255, 255, 255, 0\.62\)/.test(css)
    && /\.cats-wrap\s*\{[^}]*rgba\(255, 255, 255, 0\.60\)/.test(css)
    && (wxml.match(/class="tab-space"/g) || []).length === 2;
}

// G7 商品卡玻璃 + 语义色/权限判据不动
function cardGlassOk(css) {
  const m = css.match(/\.pc-card\s*\{[^}]*\}/);
  if (!m) return false;
  const bg = (m[0].match(/(?:^|[;\s])background\s*:\s*([^;]+);/) || [])[1] || '';
  return bg.includes('var(--glass-card)')
    && !/#fff\b|#ffffff/i.test(bg)
    && /\.pc-retail\s+\.pc-price-num\s*\{[^}]*var\(--color-retail\)/.test(css)
    && /\.pc-b2b\s+\.pc-price-num\s*\{[^}]*var\(--color-cost\)/.test(css)
    && /\.pc-dealer\s+\.pc-price-num\s*\{[^}]*var\(--color-dealer\)/.test(css);
}

function priceSemanticsOk(appCss, cardJs) {
  return /--color-retail:\s*#0E9F6E/.test(appCss)
    && /--color-cost:\s*#B7791F/.test(appCss)
    && /--color-dealer:\s*#EF4444/.test(appCss)
    && /!isLowestPriceHidden\(p, 'b2b'\)/.test(cardJs)
    && /!isLowestPriceHidden\(p, 'dealer'\)/.test(cardJs)
    && !/pc-placeholder[^>]*>\{\{product\.model\}\}/.test(read('components/product-card/product-card.wxml'));
}

// G8 底部让位
function clearanceOk(cartCss, mineCss, indexCss) {
  const footer = (cartCss.match(/\.footer\s*\{[^}]*\}/) || [''])[0];
  const mine = (mineCss.match(/\.mine\s*\{[^}]*\}/) || [''])[0];
  const tab = (indexCss.match(/\.tab-space\s*\{[^}]*\}/) || [''])[0];
  const padBottom = s => {
    const m = s.match(/(?:padding-bottom\s*:\s*calc\(|padding:[^;]*calc\()\s*(\d+)rpx/);
    return m ? Number(m[1]) : 0;
  };
  return padBottom(footer) >= 140 && /env\(safe-area-inset-bottom/.test(footer)
    && padBottom(mine) >= 150 && /env\(safe-area-inset-bottom/.test(mine)
    && /height:\s*var\(--glass-tab-space\)/.test(tab);
}

/* ── 断言 ── */

t('G1 玻璃令牌：卡片更透（≤0.6 / 收尾 ≤0.32）+ 描边高光 + 阴影 + Tab 让位高度', () => {
  ok(glassTokensOk(appWxss), 'app.wxss 玻璃令牌缺失或不满足更透要求');
});

t('G2 app.json tabBar.custom=true 且三页顺序不变；custom-tab-bar 四件套齐全', () => {
  ok(tabBarConfigOk(appJson), 'app.json tabBar 配置不对（custom 未开或 list 顺序被改）');
  ok(['index.js', 'index.json', 'index.wxml', 'index.wxss'].every(f => exists('custom-tab-bar/' + f)), 'custom-tab-bar 缺文件');
  ok(tabJson.component === true, 'custom-tab-bar/index.json 必须 component:true（否则被主包未使用守门判为未使用 JS）');
  ok(/TABS/.test(tabJs) && /\/pages\/index\/index[\s\S]*\/pages\/cart\/cart[\s\S]*\/pages\/mine\/mine/.test(tabJs), 'TABS 顺序必须与 app.json 一致');
});

t('G3 自定义 Tab Bar 是玻璃胶囊（模糊+渐变+白描边+按压反馈+中文 aria-label）', () => {
  ok(glassTabBarOk(tabWxml, tabWxss, tabJs), '玻璃 Tab Bar 样式/反馈/无障碍不达标');
});

t('G4 三个 tab 页 onShow 同步 selected（0 产品 / 1 购物车 / 2 我的）', () => {
  ok(selectedSynced(idxJs, 0), '首页未同步 selected: 0');
  ok(selectedSynced(cartJs, 1), '购物车未同步 selected: 1');
  ok(selectedSynced(mineJs, 2), '我的未同步 selected: 2');
});

t('G5 购物车角标自绘（cartCount + cartchange + 首页/购物车刷新）', () => {
  ok(badgeSelfDrawn(tabJs, cardJs, idxWxml, idxJs, cartJs), '自定义 Tab Bar 角标链路断了');
});

t('G6 首页玻璃化：晕染底 + 层级 + 搜索/库存条/品牌卡 + 两处 tab-space', () => {
  ok(homeGlassOk(idxWxml, idxWxss), '首页玻璃样式或占位缺失');
});

t('G7 商品卡玻璃化但价格语义色 / 隐藏最低价判据 / 占位块不动', () => {
  ok(cardGlassOk(cardWxss), '商品卡不是玻璃底或丢了语义色');
  ok(priceSemanticsOk(appWxss, cardJs), '价格语义色或被隐藏最低价判据被改');
});

t('G8 底部让位：购物车 footer / 我的 .mine 留出胶囊高度 + 安全区', () => {
  ok(clearanceOk(cartWxss, mineWxss, idxWxss), '底部让位高度缺失（按钮/末尾卡片会被胶囊压住）');
});

t('反向注入：旧卡透明度 / 关 custom / 缺 selected / 实底白卡必须被拒（防假绿）', () => {
  ok(!glassCardMoreTransparent('--glass-card: linear-gradient(180deg, rgba(255, 255, 255, 0.74) 0%, rgba(255, 255, 255, 0.42) 100%);'), '判据失效：概念稿旧透明度（.74→.42）竟然通过');
  ok(!glassCardMoreTransparent('--glass-card: #fff;'), '判据失效：纯白卡竟然通过');
  ok(!tabBarConfigOk(Object.assign({}, appJson, { tabBar: Object.assign({}, appJson.tabBar, { custom: false }) })), '判据失效：custom:false 竟然通过');
  ok(!selectedSynced(idxJs.replace('selected: 0', 'selected: 9'), 0), '判据失效：selected 错位竟然通过');
  ok(!cardGlassOk(cardWxss.replace('var(--glass-card)', '#fff')), '判据失效：商品卡退回 #fff 实底竟然通过');
  ok(!clearanceOk(cartWxss.replace(/calc\(144rpx \+ env\(safe-area-inset-bottom, 0rpx\)\)/, '16rpx'), mineWxss, idxWxss), '判据失效：购物车底部未让位竟然通过');
  ok(!badgeSelfDrawn(tabJs, cardJs.split("triggerEvent('cartchange'").join("triggerEvent('x'"), idxWxml, idxJs, cartJs), '判据失效：角标事件断链竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.split('--radius-pill: 999rpx').join('/* removed */'), tabJs), '判据失效：Tab Bar 缺局部令牌（会退化成直角）竟然通过');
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
