// Claw/check-ui-liquid-glass.js —— iOS 27 液态玻璃回归守门（2026-12-18 建立，v1.5.86 扩围）
//
// v1.5.86 范围：
//   ① 全局玻璃透明度再降一档（卡片 0.42→0.20；Tab Bar 0.46→0.22；选中态 0.12→0.05）
//   ② 三栏（产品/购物车/我的）左右切换「水滴」进场动画（utils/tab-transition.js + 三页 + 全局 keyframes）
//   ③ 首页品牌筛选从横排胶囊改为玻璃下拉（触发器 + 网格面板 + 多选 + 清空/完成）
//   ④ 玻璃效果同步到 详情 / 购物车 / 订单列表 / 我的（全局 .glass-bg 晕染底 + 各页卡片玻璃化）
//
// 守的是什么：
//   G1  全局玻璃令牌更透 + 描边/高光/阴影/Tab 让位 + 全局 .glass-bg 晕染底
//   G2  app.json tabBar.custom=true，三页顺序不变；custom-tab-bar 四件套齐全
//   G3  自定义 Tab Bar 玻璃胶囊：模糊 + 更透的底色/选中态 + 白描边 + 组件内局部令牌（防退化直角）+ 按压/aria
//   G4  三个 tab 页 onShow 同步 selected（0 产品 / 1 购物车 / 2 我的）
//   G5  购物车角标自绘（原生 setTabBarBadge 在 custom tabBar 下不生效）
//   G6  首页：晕染底 + 层级 + 玻璃搜索/库存条/类别栏 + 两处 tab-space
//   G7  商品卡玻璃化，价格语义色 / 隐藏最低价判据 / 占位块不动
//   G8  底部让位：购物车 footer、我的 .mine 留出胶囊高度 + 安全区
//   G9  三栏切换水滴过渡：方向记录 → 目标页进场类 → 关键帧；三页根节点挂 {{tabEnter}}
//   G10 品牌下拉：触发器/遮罩/面板/网格/清空/完成 + 无横排 brand-strip + JS 方法齐全
//   G11 全页玻璃同步：详情 / 购物车 / 订单列表 / 我的均有 glass-bg 与卡片玻璃底
//   G12 反向注入：旧透明度 / 关 custom / 缺 selected / 实底白卡 / 缺玻璃底 / 旧横排品牌必须被拒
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
const cartWxml = read('pages/cart/cart.wxml');
const cartWxss = read('pages/cart/cart.wxss');
const mineJs = read('pages/mine/mine.js');
const mineWxml = read('pages/mine/mine.wxml');
const mineWxss = read('pages/mine/mine.wxss');
const detailWxml = read('pages/product/detail.wxml');
const detailWxss = read('pages/product/detail.wxss');
const orderWxml = read('pages/order/list.wxml');
const orderWxss = read('pages/order/list.wxss');
const cardJs = read('components/product-card/product-card.js');
const cardWxss = read('components/product-card/product-card.wxss');

/* ── 判据函数（前向 + 反向注入复用，防判据假绿） ── */

function gradAlphas(block, decl) {
  const re = new RegExp(decl + '\\s*:\\s*([^;]+);');
  const m = block.match(re);
  if (!m) return [];
  const out = [];
  const g = m[1].match(/gradient\([^;]+/);
  if (!g) return [];
  for (const x of g[0].matchAll(/rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/g)) out.push(Number(x[1]));
  return out;
}

// G1 卡片渐变必须「更透」：每个 stop alpha 在 (0, 0.45]，且最低 stop ≤ 0.22（上一版 0.52→0.28）
function glassCardMoreTransparent(src) {
  const m = src.match(/--glass-card\s*:\s*([^;]+);/);
  if (!m) return false;
  const alphas = [];
  for (const x of m[1].matchAll(/rgba\([^)]*,\s*([\d.]+)\)/g)) alphas.push(Number(x[1]));
  if (alphas.length < 2) return false;
  return alphas.every(a => a > 0 && a <= 0.45) && Math.min.apply(null, alphas) <= 0.22;
}

function glassTokensOk(src) {
  return glassCardMoreTransparent(src)
    && /--glass-card-strong\s*:\s*linear-gradient\([^;]*rgba\(255,\s*255,\s*255,\s*0\.62\)[^;]*rgba\(255,\s*255,\s*255,\s*0\.38\)/.test(src)
    && /--glass-border\s*:\s*rgba\(255,\s*255,\s*255,\s*0\.88\)/.test(src)
    && /--glass-highlight\s*:\s*inset 0 2rpx 2rpx/.test(src)
    && /--glass-shadow\s*:/.test(src)
    && /--glass-tab-space\s*:\s*calc\(\s*150rpx \+ env\(safe-area-inset-bottom/.test(src);
}

// 全局晕染底：固定定位、不吃点击、三团径向渐变
function globalBackdropOk(src) {
  const m = src.match(/\.glass-bg\s*\{[^}]*\}/);
  if (!m) return false;
  return /position:\s*fixed/.test(m[0])
    && /pointer-events:\s*none/.test(m[0])
    && /radial-gradient\(/.test(m[0])
    && /z-index:\s*0/.test(m[0]);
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
  const bar = (wxss.match(/\.gt-bar\s*\{[^}]*\}/) || [''])[0];
  const on = (wxss.match(/\.gt-on\s*\{[^}]*\}/) || [''])[0];
  const barAlphas = gradAlphas(bar, 'background');
  const onAlphas = gradAlphas(on, 'background');
  // 底色与选中态都必须比上一版（0.72→0.44 / 0.16→0.08）更透
  const barOk = barAlphas.length >= 2 && barAlphas.every(a => a > 0 && a <= 0.5) && Math.max.apply(null, barAlphas) <= 0.48;
  const onOk = onAlphas.length >= 2 && onAlphas.every(a => a > 0 && a <= 0.12) && Math.max.apply(null, onAlphas) <= 0.12;
  return localTokens && barOk && onOk
    && /gt-bar/.test(wxml)
    && /backdrop-filter:\s*blur\(22px\)/.test(wxss)
    && /-webkit-backdrop-filter:\s*blur\(22px\)/.test(wxss)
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
function homeGlassOk(wxml, css, app) {
  return /class="glass-bg"/.test(wxml)
    && globalBackdropOk(app)
    && /\.admin-for,\s*\.home\s*\{[^}]*position:\s*relative[^}]*z-index:\s*1/.test(css)
    && /\.search-box\s*\{[^}]*backdrop-filter:\s*blur\(14px\)/.test(css)
    && /\.search-box\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.54\)/.test(css)
    && /\.stock-bar\s*\{[^}]*border:\s*2rpx solid var\(--glass-border\)/.test(css)
    && /\.stock-bar\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.46\)/.test(css)
    && /\.cats-wrap\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.40\)/.test(css)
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

// G9 三栏切换水滴过渡
function tabTransitionOk(app, tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, utilSrc) {
  return /tab-enter-right\s*\{\s*animation:\s*tab-drop-from-right/.test(app)
    && /tab-enter-left\s*\{\s*animation:\s*tab-drop-from-left/.test(app)
    && /@keyframes tab-drop-from-right/.test(app)
    && /@keyframes tab-drop-from-left/.test(app)
    && /scale\(/.test(app)
    && /function mark\s*\(/.test(utilSrc) && /function consume\s*\(/.test(utilSrc) && /function applyEnter\s*\(/.test(utilSrc)
    && /module\.exports\s*=\s*\{[^}]*mark[^}]*consume[^}]*applyEnter/.test(utilSrc)
    && /tabTransition\.mark\(/.test(tabJs)
    && /tabTransition\.applyEnter\(this\)/.test(idxJs)
    && /tabTransition\.applyEnter\(this\)/.test(cartJs)
    && /tabTransition\.applyEnter\(this\)/.test(mineJs)
    && /class="container \{\{tabEnter\}\}"/.test(idxWxml)
    && /class="container \{\{tabEnter\}\}"/.test(cartWxml)
    && /class="mine \{\{tabEnter\}\}"/.test(mineWxml)
    && /tabEnter:\s*''/.test(idxJs) && /tabEnter:\s*''/.test(cartJs) && /tabEnter:\s*''/.test(mineJs);
}

// G10 品牌区：原横排品牌条保留 + 新增「品牌列表」下拉（触发器/遮罩/面板/网格/清空/完成）
function brandDropdownOk(wxml, css, js) {
  const hideBlock = js.slice(js.indexOf('onHide()'), js.indexOf('onCartChange('));
  const stripOk = /<scroll-view class="brand-strip"/.test(wxml)
    && /class="bs-item bs-all[^"]*"[^>]*bindtap="onBrandTap" data-name=""/.test(wxml)
    && /class="bs-item tap-bg[^"]*"[^>]*bindtap="onBrandTap" data-name="\{\{item\.name\}\}"/.test(wxml)
    && /\.brand-strip\s*\{/.test(css)
    && /\.bs-item\s*\{/.test(css);
  const dropOk = /class="brand-row"/.test(wxml)
    && /class="bd-trigger-slot"/.test(wxml)
    && /class="bd-trigger tap-scale/.test(wxml)
    && /bindtap="toggleBrandDrop"/.test(wxml)
    && /class="bd-mask"[^>]*bindtap="closeBrandDrop"/.test(wxml)
    && /class="bd-panel"/.test(wxml)
    && /class="bd-grid"/.test(wxml)
    && /bindtap="onBrandTap" data-name="\{\{item\.name\}\}"/.test(wxml)
    && /bindtap="clearBrands"/.test(wxml)
    && /bindtap="closeBrandDrop">完成/.test(wxml)
    && /toggleBrandDrop\s*\(\)\s*\{/.test(js)
    && /closeBrandDrop\s*\(\)\s*\{/.test(js)
    && /clearBrands\s*\(\)\s*\{/.test(js)
    && /brandDropOpen:\s*false/.test(js)
    && /brandDropText:\s*'全部品牌'/.test(js)
    && /dropText = '已选 ' \+ sel\.length \+ ' 个品牌'/.test(js)
    && /brandDropOpen:\s*false/.test(hideBlock)
    && /\.brand-row\s*\{/.test(css)
    && /\.brand-row \.bd-trigger\s*\{/.test(css)
    && /\.brand-row \.bd-panel\s*\{[^}]*backdrop-filter:\s*blur\(22px\)/.test(css)
    && /\.brand-row \.bd-item\s*\{/.test(css)
    && /\.brand-row \.bd-item-on\s*\{/.test(css);
  return stripOk && dropOk;
}

// G11 全页玻璃同步（详情 / 购物车 / 订单列表 / 我的）
function otherPagesGlassOk(cartWxml, cartCss, mineWxml, mineWxss, detailWxml, detailWxss, orderWxml, orderWxss) {
  const cartOk = /class="glass-bg"/.test(cartWxml)
    && /\.cart-item\s*\{[^}]*var\(--glass-card\)/.test(cartCss)
    && /\.cart-item\s*\{[^}]*var\(--glass-border\)/.test(cartCss)
    && /\.footer\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.42\)/.test(cartCss)
    && /\.footer\s*\{[^}]*backdrop-filter:\s*blur\(20px\)/.test(cartCss);
  const mineOk = /class="glass-bg"/.test(mineWxml)
    && /class="mine-body"/.test(mineWxml)
    && /\.mine-body\s*\{[^}]*z-index:\s*1/.test(mineWxss)
    && /\.mine \.card\s*\{[^}]*var\(--glass-card\)/.test(mineWxss)
    && /\.mine \.card\s*\{[^}]*var\(--glass-border\)/.test(mineWxss);
  const detailOk = /class="glass-bg"/.test(detailWxml)
    && /\.detail-scroll\s*\{[^}]*z-index:\s*1/.test(detailWxss)
    && /\.detail-scroll \.card\s*\{[^}]*var\(--glass-card\)/.test(detailWxss)
    && /\.gallery\s*\{[^}]*var\(--glass-border\)/.test(detailWxss)
    && /\.footer\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.42\)/.test(detailWxss)
    && /\.footer\s*\{[^}]*backdrop-filter:\s*blur\(20px\)/.test(detailWxss);
  const orderOk = /class="glass-bg"/.test(orderWxml)
    && /\.olist \.o-card\s*\{[^}]*var\(--glass-card\)/.test(orderWxss)
    && /\.olist \.o-card\s*\{[^}]*var\(--glass-border\)/.test(orderWxss)
    && /\.toolbar\s*\{[^}]*backdrop-filter:\s*blur\(20px\)/.test(orderWxss)
    && /\.search-bar2\s*\{[^}]*var\(--glass-border\)/.test(orderWxss);
  return cartOk && mineOk && detailOk && orderOk;
}

/* ── 断言 ── */

t('G1 玻璃令牌：卡片更透（≤0.45 / 收尾 ≤0.22）+ 强档 + 描边高光 + 阴影 + Tab 让位', () => {
  ok(glassTokensOk(appWxss), 'app.wxss 玻璃令牌缺失或不满足更透要求');
});

t('G1b 全局 .glass-bg 晕染底：fixed / 不吃点击 / 径向渐变 / z-index:0', () => {
  ok(globalBackdropOk(appWxss), 'app.wxss 缺少全局 .glass-bg 晕染底');
});

t('G2 app.json tabBar.custom=true 且三页顺序不变；custom-tab-bar 四件套齐全', () => {
  ok(tabBarConfigOk(appJson), 'app.json tabBar 配置不对（custom 未开或 list 顺序被改）');
  ok(['index.js', 'index.json', 'index.wxml', 'index.wxss'].every(f => exists('custom-tab-bar/' + f)), 'custom-tab-bar 缺文件');
  ok(tabJson.component === true, 'custom-tab-bar/index.json 必须 component:true（否则被主包未使用守门判为未使用 JS）');
  ok(/TABS/.test(tabJs) && /\/pages\/index\/index[\s\S]*\/pages\/cart\/cart[\s\S]*\/pages\/mine\/mine/.test(tabJs), 'TABS 顺序必须与 app.json 一致');
});

t('G3 自定义 Tab Bar：玻璃胶囊 + 底色/选中态更透 + 局部令牌 + 按压/中文 aria-label', () => {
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

t('G6 首页玻璃化：晕染底 + 层级 + 搜索/库存条/类别栏更透 + 两处 tab-space', () => {
  ok(homeGlassOk(idxWxml, idxWxss, appWxss), '首页玻璃样式或占位缺失');
});

t('G7 商品卡玻璃化但价格语义色 / 隐藏最低价判据 / 占位块不动', () => {
  ok(cardGlassOk(cardWxss), '商品卡不是玻璃底或丢了语义色');
  ok(priceSemanticsOk(appWxss, cardJs), '价格语义色或被隐藏最低价判据被改');
});

t('G8 底部让位：购物车 footer / 我的 .mine 留出胶囊高度 + 安全区', () => {
  ok(clearanceOk(cartWxss, mineWxss, idxWxss), '底部让位高度缺失（按钮/末尾卡片会被胶囊压住）');
});

t('G9 三栏切换水滴过渡：方向记录 → 目标页进场类 → 关键帧，三页根节点挂 tabEnter', () => {
  ok(exists('utils/tab-transition.js'), 'utils/tab-transition.js 缺失');
  ok(tabTransitionOk(appWxss, tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, read('utils/tab-transition.js')), '三栏切换动画链路不完整');
});

t('G10 品牌区：原横排品牌条保留（可横滑/多选）+ 新增「品牌列表」下拉（触发器/遮罩/面板/网格/清空/完成）', () => {
  ok(brandDropdownOk(idxWxml, idxWxss, idxJs), '品牌横列被删或品牌下拉结构/逻辑缺失');
});

t('G11 全页玻璃同步：详情 / 购物车 / 订单列表 / 我的 都有玻璃底与玻璃卡', () => {
  ok(otherPagesGlassOk(cartWxml, cartWxss, mineWxml, mineWxss, detailWxml, detailWxss, orderWxml, orderWxss), '有页面还没接入玻璃底/玻璃卡片');
});

t('G12 反向注入：旧透明度 / 旧 Tab 底 / 关 custom / 缺 selected / 实底白卡 / 缺玻璃底 / 旧品牌条必须被拒', () => {
  ok(!glassCardMoreTransparent('--glass-card: linear-gradient(180deg, rgba(255, 255, 255, 0.52) 0%, rgba(255, 255, 255, 0.28) 100%);'), '判据失效：上一版卡片透明度（.52/.28）竟然通过');
  ok(!glassCardMoreTransparent('--glass-card: #fff;'), '判据失效：纯白卡竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.split('0.46').join('0.72').split('0.22').join('0.44'), tabJs), '判据失效：旧 Tab Bar 透明底（0.72/0.44）竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.split('0.12').join('0.16').split('0.05').join('0.08'), tabJs), '判据失效：旧选中态透明度（0.16/0.08）竟然通过');
  ok(!tabBarConfigOk(Object.assign({}, appJson, { tabBar: Object.assign({}, appJson.tabBar, { custom: false }) })), '判据失效：custom:false 竟然通过');
  ok(!selectedSynced(idxJs.replace('selected: 0', 'selected: 9'), 0), '判据失效：selected 错位竟然通过');
  ok(!cardGlassOk(cardWxss.replace('var(--glass-card)', '#fff')), '判据失效：商品卡退回 #fff 实底竟然通过');
  ok(!clearanceOk(cartWxss.replace(/calc\(144rpx \+ env\(safe-area-inset-bottom, 0rpx\)\)/, '16rpx'), mineWxss, idxWxss), '判据失效：购物车底部未让位竟然通过');
  ok(!badgeSelfDrawn(tabJs, cardJs.split("triggerEvent('cartchange'").join("triggerEvent('x'"), idxWxml, idxJs, cartJs), '判据失效：角标事件断链竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.split('--radius-pill: 999rpx').join('/* removed */'), tabJs), '判据失效：Tab Bar 缺局部令牌（会退化成直角）竟然通过');
  ok(!tabTransitionOk(appWxss.replaceAll('tab-enter-right', 'x'), tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, read('utils/tab-transition.js')), '判据失效：去掉进场类竟然通过');
  ok(!otherPagesGlassOk(cartWxml.replace('class="glass-bg"', ''), cartWxss, mineWxml, mineWxss, detailWxml, detailWxss, orderWxml, orderWxss), '判据失效：购物车缺晕染底竟然通过');
  ok(!brandDropdownOk(idxWxml.replace('class="brand-row"', 'class="brand-old"'), idxWxss, idxJs), '判据失效：缺下拉容器竟然通过');
  ok(!brandDropdownOk(idxWxml.replace(/<scroll-view class="brand-strip"[\s\S]*?<\/scroll-view>/, ''), idxWxss, idxJs), '判据失效：删掉原横排品牌条竟然通过');
  ok(!brandDropdownOk(idxWxml, idxWxss, idxJs.replace("brandDropText: '全部品牌'", 'x: 1')), '判据失效：缺品牌触发器文案初始值竟然通过');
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
