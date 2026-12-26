// Claw/check-ui-liquid-glass.js —— iOS 27 液态玻璃 + 交互回归守门（2026-12-18 建立，v1.5.86 扩围，v1.5.87 迭代）
//
// v1.5.87 范围：
//   ① 底部 Tab Bar 选中高亮改为「水滴滑块」：切换时拉长左右滑动 + 拖尾光晕 + 落位回弹（参考录屏）
//   ② 页面进场跳入动画（tab-enter-*）暂时关闭（用户反馈生硬）：开关 ENABLE_ENTER=false，链路保留
//   ③ 品牌区：去掉右侧「品牌列表」按钮，整个品牌显示框本身可下拉（点框 / 下拉手势 / 底部把手）拉出全部品牌面板
//   ④ 购物车角标实时化：utils/cart 增加 onCartBadgeChange 订阅，任何写购物车动作实时推给 Tab Bar
//   ⑤ 「我的」待处理角标：cloudfunctions/pendingCounts（只 count）+ utils/todos + 我的页各细分卡片 + Tab Bar「我的」角标
//   ⑥ 首页弹窗入口从「商品管理」移到「通知设置」
//
// 守的是什么：
//   G1  全局玻璃令牌更透 + 描边/高光/阴影/Tab 让位 + 全局 .glass-bg 晕染底
//   G2  app.json tabBar.custom=true，三页顺序不变；custom-tab-bar 四件套齐全
//   G3  自定义 Tab Bar 玻璃胶囊 + 水滴滑块（拉伸/拖尾/spring/瞬移关过渡）+ 高亮只在滑块上 + 双角标
//   G4  三个 tab 页 onShow 调 selectTab（0 产品 / 1 购物车 / 2 我的）
//   G5  角标实时化：购物车订阅 cart 变化 + 触发事件 + 购物车页 syncTabBadge
//   G6  首页：晕染底 + 层级 + 玻璃搜索/库存条/类别栏 + 两处 tab-space
//   G7  商品卡玻璃化，价格语义色 / 隐藏最低价判据 / 占位块不动
//   G8  底部让位：购物车 footer、我的 .mine 留出胶囊高度 + 安全区
//   G9  三栏切换：页面进场动画关闭（ENABLE_ENTER=false + 提前 return），但三页挂点 / 关键帧 / mark 起点链路保留
//   G10 品牌区：原横排品牌条保留（catchtap 筛选）+ 整个品牌框可下拉（手势 / 把手 / bindtap），不再有右侧按钮
//   G11 全页玻璃同步：详情 / 购物车 / 订单列表 / 我的均有 glass-bg 与卡片玻璃底
//   G12 反向注入：旧透明度 / 缺滑块 / 选中态抢底 / 关 custom / selected 错位 / 实底白卡 / 缺玻璃底 / 品牌旧结构必须被拒
//   G13 「我的」待处理角标：pendingCounts 只 count + todos 换算 + 我的页四张卡片角标 + Tab 角标
//   G14 首页弹窗入口：商品管理已移除，通知设置已接入
//
// 运行：node Claw/check-ui-liquid-glass.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');
const read = rel => fs.readFileSync(path.join(MP, rel), 'utf8');
const exists = rel => fs.existsSync(path.join(MP, rel));
const readRepo = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const existsRepo = rel => fs.existsSync(path.join(ROOT, rel));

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
// v1.5.136：单页面三栏 —— 购物车/我的 逻辑迁入 components/tab-* 视图组件（pages/cart|mine 只剩旧入口转发壳）
const cartJs = read('components/tab-cart/tab-cart.js');
const cartUtil = read('utils/cart.js');
const cartWxml = read('components/tab-cart/tab-cart.wxml');
const cartWxss = read('components/tab-cart/tab-cart.wxss');
const mineJs = read('components/tab-mine/tab-mine.js');
const mineWxml = read('components/tab-mine/tab-mine.wxml');
// v1.5.111：通用设置页（提交日志入口已迁入，G15 连带检查）
const settingsJs = read('pages/settings/settings.js');
const settingsWxml = read('pages/settings/settings.wxml');
const mineWxss = read('components/tab-mine/tab-mine.wxss');
const detailWxml = read('pages/product/detail.wxml');
const detailWxss = read('pages/product/detail.wxss');
const orderWxml = read('pages/order/list.wxml');
const orderWxss = read('pages/order/list.wxss');
const cardJs = read('components/product-card/product-card.js');
const cardWxss = read('components/product-card/product-card.wxss');
const utilTabTransition = read('utils/tab-transition.js');
const todosSrc = read('utils/todos.js');
const productsWxml = read('pages/admin/products/products.wxml');
const productsJs = read('pages/admin/products/products.js');
const notifyWxml = read('pages/admin/notify.wxml');
const notifyJs = read('pages/admin/notify.js');
const pendingCf = readRepo('cloudfunctions/pendingCounts/index.js');
const notifyCf = readRepo('cloudfunctions/notifyAdmin/index.js');
const appJs = read('app.js');
const cloudUtil = read('utils/cloud.js');
const applogJs = read('utils/applog.js');
const customersJs = read('pages/admin/customers.js');
const customersWxml = read('pages/admin/customers.wxml');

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

function blockOf(css, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp('(?:^|[\\s}])' + esc + '\\s*\\{[^}]*\\}'));
  return m ? m[0] : '';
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
  // v1.5.139：.glass-bg 拆成定位块 + 主题变量块（不再写死日间渐变，渐变由 --glass-bg-image 提供）
  const blocks = src.match(/\.glass-bg\s*\{[^}]*\}/g) || [];
  if (!blocks.length) return false;
  const all = blocks.join('\n');
  return /position:\s*fixed/.test(all)
    && /pointer-events:\s*none/.test(all)
    && /z-index:\s*0/.test(all)
    && /background-color:\s*var\(--page-bg-solid,\s*transparent\)/.test(all)
    && /background-image:\s*var\(--glass-bg-image,\s*none\)/.test(all)
    && /radial-gradient\(/.test(src);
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
  const localTokens = /--radius-card:\s*16rpx/.test(wxss)
    && /--glass-border:\s*rgba\(255,\s*255,\s*255,\s*0\.88\)/.test(wxss)
    && /--glass-highlight:\s*inset 0 2rpx 2rpx/.test(wxss);
  const bar = blockOf(wxss, '.gt-bar');
  const dropIn = blockOf(wxss, '.gt-drop-in');
  const on = blockOf(wxss, '.gt-on');
  const barAlphas = gradAlphas(bar, 'background');
  const dropAlphas = gradAlphas(dropIn, 'background');
  // v1.5.113：底色/选中高亮改走主题令牌（夜间要同步变暗）；
  // 仍保留旧字面量的判据，防止把令牌偷偷换回不透明的旧实底。
  const barOk = /background:\s*var\(--glass-card\)/.test(bar)
    || (barAlphas.length >= 2 && barAlphas.every(a => a > 0 && a <= 0.5) && Math.max.apply(null, barAlphas) <= 0.48);
  const dropOk = /background:\s*var\(--color-primary-bg\)/.test(dropIn)
    || (dropAlphas.length >= 2 && dropAlphas.every(a => a > 0 && a <= 0.12) && Math.max.apply(null, dropAlphas) <= 0.12);
  // 选中高亮只能由滑动水滴承载：.gt-on 只留颜色，不许再铺底（否则滑动时新旧两栏同时亮）
  const onNoBg = !!on && !/(?:^|[;\s])background(?:-color)?\s*:/.test(on);
  const dropSlide = /gt-drop-track/.test(wxml) && /gt-drop-in/.test(wxml)
    && /style="transform: translateX\(\{\{selected \* 100\}\}%\)"/.test(wxml)
    && /class="gt-drop \{\{dropMoving \? 'gt-drop-moving ' \+ dropDir : ''\}\}/.test(wxml)
    && /\.gt-drop\.gt-no-anim\s*\{\s*transition:\s*none;\s*\}/.test(wxss)
    && /\.gt-drop\s*\{[^}]*transition:\s*transform 280ms cubic-bezier\(/.test(wxss)
    && /\.gt-drop-moving \.gt-drop-in\s*\{[^}]*scale\(1\.16,\s*0\.82\)/.test(wxss)
    && /\.gt-drop\.gt-drop-moving\.to-right::before\s*\{[^}]*translateX\(-18rpx\)/.test(wxss)
    && /\.gt-drop\.gt-drop-moving\.to-left::before\s*\{[^}]*translateX\(18rpx\)/.test(wxss);
  // 角标挂在底部按钮（.gt-item）右上角，不再塞在图标（.gt-ic-wrap）里（v1.5.88）
  const icWrap = (wxml.match(/<view class="gt-ic-wrap">[\s\S]*?<\/view>/) || [''])[0];
  const afterIc = wxml.slice(wxml.indexOf('</view>', wxml.indexOf('gt-ic-wrap')) + 7);
  const badgeAtCorner = !!icWrap && !/gt-badge/.test(icWrap)
    && /<text wx:if="\{\{index === 2 && cartBadge\}\}" class="gt-badge">/.test(afterIc)
    && /<text wx:if="\{\{index === 3 && todoBadge\}\}" class="gt-badge">/.test(afterIc)
    && /\.gt-badge\s*\{[^}]*position:\s*absolute[^}]*top:\s*0;[^}]*right:\s*12rpx;/.test(wxss);
  return localTokens && barOk && dropOk && onNoBg && dropSlide && badgeAtCorner
    && /gt-bar/.test(wxml)
    && /backdrop-filter:\s*blur\(22px\)/.test(wxss)
    && /-webkit-backdrop-filter:\s*blur\(22px\)/.test(wxss)
    && /border:\s*2rpx solid var\(--glass-border\)/.test(wxss)
    && /border-radius:\s*var\(--radius-card\)/.test(wxss)
    && /tap-scale/.test(wxml)
    && /hover-class="tap-scale-pressed"/.test(wxml)
    && /aria-label="\{\{item\.text\}\}"/.test(wxml)
    && /wx\.switchTab/.test(js)
    && /selectTab\s*\(idx\)/.test(js) && /_slideFrom\s*\(/.test(js)
    && /tabTransition\.takeStart\(\)/.test(js) && /todos\.sync\(\)/.test(js)
    && /refreshTodoBadge/.test(js) && /todos\.onChange/.test(js)
    && /wx:if="\{\{index === 2 && cartBadge\}\}"/.test(wxml)
    && /wx:if="\{\{index === 3 && todoBadge\}\}"/.test(wxml)
    && !/border[^;]*\b1rpx\b/.test(wxss);
}

// G4 三个 tab 页 onShow 调 selectTab 同步选中
function selectedSynced(src, idx) {
  return new RegExp("getTabBar\\(\\)\\.selectTab\\(" + idx + "\\)").test(src)
    || new RegExp("\\btb\\.selectTab\\(" + idx + "\\)").test(src);
}

// G5 角标实时化：自定义 Tab Bar 自绘 + 订阅 cart 写入
function badgeSelfDrawn(tabJs, cardJs, idxWxml, idxJs, cartJs, cartUtilSrc) {
  return /cartCount\(\)/.test(tabJs)
    && /refreshBadge\s*\(/.test(tabJs)
    && /pageLifetimes/.test(tabJs)
    && /attached\(\)\s*\{/.test(tabJs)
    && /onCartBadgeChange/.test(tabJs)
    && /onCartBadgeChange/.test(cartUtilSrc)
    && /badgeTextOf/.test(cartUtilSrc)
    && /badgeListeners/.test(cartUtilSrc)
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
    && (/\.search-box\s*\{[^}]*background:\s*var\(--glass-card-strong\)/.test(css)
      || /\.search-box\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.54\)/.test(css))
    && /\.stock-bar\s*\{[^}]*border:\s*2rpx solid var\(--glass-border\)/.test(css)
    && (/\.stock-bar\s*\{[^}]*background:\s*var\(--glass-card(?:-strong)?\)/.test(css)
      || /\.stock-bar\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.46\)/.test(css))
    && (/\.cats-wrap\s*\{[^}]*background:\s*var\(--glass-card(?:-strong)?\)/.test(css)
      || /\.cats-wrap\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.40\)/.test(css))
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

// G9 三栏切换：进场动画暂关（开关 + 提前 return），链路 / 三页挂点 / 关键帧保留
function tabTransitionOk(app, tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, utilSrc) {
  const chain = /tab-enter-right\s*\{\s*animation:\s*tab-drop-from-right/.test(app)
    && /tab-enter-left\s*\{\s*animation:\s*tab-drop-from-left/.test(app)
    && /@keyframes tab-drop-from-right/.test(app)
    && /@keyframes tab-drop-from-left/.test(app)
    && /function mark\s*\(/.test(utilSrc) && /function consume\s*\(/.test(utilSrc)
    && /function takeStart\s*\(/.test(utilSrc) && /function applyEnter\s*\(/.test(utilSrc)
    && /module\.exports\s*=\s*\{[^}]*mark[^}]*consume[^}]*takeStart[^}]*applyEnter/.test(utilSrc)
    && /tabTransition\.mark\(/.test(tabJs)
    && /tabTransition\.takeStart\(\)/.test(tabJs)
    && /tabTransition\.applyEnter\(this\)/.test(idxJs)
    && /tabTransition\.applyEnter\(this\)/.test(cartJs)
    && /tabTransition\.applyEnter\(this\)/.test(mineJs)
    && /class="container \{\{tabEnter\}\}"/.test(idxWxml)
    && /class="container \{\{tabEnter\}\}"/.test(cartWxml)
    && /class="mine \{\{tabEnter\}\}"/.test(mineWxml)
    && /tabEnter:\s*''/.test(idxJs) && /tabEnter:\s*''/.test(cartJs) && /tabEnter:\s*''/.test(mineJs);
  // v1.5.87：用户反馈页面打开时跳入动画生硬 → 暂时关闭；只改开关即可重新开启
  const dormant = /const ENABLE_ENTER = false;/.test(utilSrc)
    && /function applyEnter\(page\)\s*\{\s*if \(!ENABLE_ENTER\) return;/.test(utilSrc);
  return chain && dormant;
}

// G10 品牌区（v1.5.88）：整个品牌区是一张大玻璃卡 + 原横排品牌条保留 + 整框可下拉（无右侧按钮），
//     下拉箭头画在大卡下沿、不单独做成小卡片；内部品牌项不再各自成卡
function brandDropdownOk(wxml, css, js) {
  // v1.5.136：离页收面板逻辑拆进 _leaveIndex()（内部切栏和页面 onHide 共用）
  const hideBlock = js.slice(js.indexOf('_leaveIndex()'), js.indexOf('onCartChange('));
  const stripOk = /<scroll-view class="brand-strip"/.test(wxml)
    && /class="bs-item bs-all[^"]*"[^>]*catchtap="onBrandTap" data-name=""/.test(wxml)
    && /class="bs-item tap-bg[^"]*"[^>]*catchtap="onBrandTap" data-name="\{\{item\.name\}\}"/.test(wxml)
    && /\.brand-strip\s*\{[^}]*position:\s*relative[^}]*z-index:\s*3/.test(css)
    && /\.brand-strip\s*\{[^}]*background:\s*transparent/.test(css)
    && /\.bs-item\s*\{/.test(css);
  const bigCard = /\.brand-row\s*\{[^}]*background:\s*var\(--glass-card\)/.test(css)
    && /\.brand-row\s*\{[^}]*border:\s*2rpx solid var\(--glass-border\)/.test(css)
    && /\.brand-row\s*\{[^}]*border-radius:\s*var\(--radius-card\)/.test(css)
    && /\.brand-row\s*\{[^}]*backdrop-filter:\s*blur\(18px\)/.test(css)
    && /\.brand-row\s*\{[^}]*width:\s*calc\(100% - 32rpx\)/.test(css);
  const innerFlat = /\.bs-item\s*\{[^}]*background:\s*transparent/.test(css)
    && /\.bs-item\s*\{[^}]*box-shadow:\s*none/.test(css)
    && !/\.bs-item\s*\{[^}]*linear-gradient/.test(css);
  const handleBlock = (css.match(/\.bd-handle\s*\{[^}]*\}/) || [''])[0];
  const handleNoCard = !!handleBlock
    && /background:\s*transparent/.test(handleBlock)
    && /border:\s*none/.test(handleBlock)
    && /box-shadow:\s*none/.test(handleBlock)
    && !/backdrop-filter/.test(handleBlock);
  // v1.5.91：面板必须是品牌大卡的内嵌展开区（同一张卡）——
  // 透明坐在卡面上，不允许自带底色/描边/阴影/模糊（那会拼成两张卡）；
  // 遮罩必须移出品牌卡（z-index:10 画在卡面之下），否则展开时卡面被压暗、面板却亮着。
  const panelBlock = (css.match(/\.brand-row \.bd-panel\s*\{[^}]*\}/) || [''])[0];
  const panelSameCard = !!panelBlock
    && /position:\s*relative/.test(panelBlock)
    && /background:\s*transparent/.test(panelBlock)
    && /border:\s*none/.test(panelBlock)
    && /box-shadow:\s*none/.test(panelBlock)
    && !/backdrop-filter:\s*blur/.test(panelBlock)
    && !/linear-gradient/.test(panelBlock)
    && (/z-index:\s*10;\s*\n\s*background:\s*var\(--mask-soft\)/.test(css)
      || /z-index:\s*10;\s*\n\s*background:\s*rgba\(15,\s*23,\s*42,\s*0\.16\)/.test(css));
  // v1.5.116：品牌卡顶部固定，只有底部长出面板 —— 卡上不再整卡 translateY，面板走 .bd-reveal 的 max-height
  const boxOk = /class="brand-row[^"]*"\s*\n?\s*bindtap="toggleBrandDrop"/.test(wxml)
    && !/brandCardY/.test(wxml)
    && /class="bd-reveal[^"]*"[^>]*style="max-height:\{\{brandReveal\}\}rpx/.test(wxml)
    && /class="bd-handle\b/.test(wxml)
    && /class="bd-handle-chev"/.test(wxml)
    && /bindtouchstart="onBrandTouchStart"/.test(wxml)
    && /bindtouchmove="onBrandTouchMove"/.test(wxml)
    && /bindtouchend="onBrandTouchEnd"/.test(wxml)
    && !/bd-trigger/.test(wxml) && !/bd-trigger/.test(css)
    && /class="bd-mask[^"]*"[^>]*catchtap="closeBrandDrop"/.test(wxml)
    && /class="bd-panel[^"]*"[^>]*catchtap="noop"/.test(wxml)
    && /bd-closing/.test(wxml)                          // v1.5.96 收起时面板挂 closing 类（过渡期间不响应点击）
    && /pointer-events:\s*none/.test((css.match(/\.bd-reveal\.bd-closing\s*\{[^}]*\}/) || [''])[0])
    && /transition:\s*max-height\s+\d+ms/.test((css.match(/\.bd-reveal\s*\{[^}]*\}/) || [''])[0])  // v1.5.116 揭示高度走内联 style + 过渡
    && /bd-drag/.test(wxml) && /\.bd-drag/.test(css)    // 跟手拖拽：拖动中关过渡，揭示高度实时跟手指
    && /brandReveal/.test(js)                           // 松手按揭示高度决定弹到全开或缩回卸载
    && /class="bd-grid"/.test(wxml)
    && /bindtap="onBrandTap" data-name="\{\{item\.name\}\}"/.test(wxml)
    && /bindtap="clearBrands"/.test(wxml)
    && /bindtap="closeBrandDrop">完成/.test(wxml)
    && /toggleBrandDrop\s*\(\)\s*\{/.test(js)
    && /closeBrandDrop\s*\(\)\s*\{/.test(js)
    && /clearBrands\s*\(\)\s*\{/.test(js)
    && /onBrandTouchStart\s*\(/.test(js) && /onBrandTouchMove\s*\(/.test(js) && /onBrandTouchEnd\s*\(/.test(js)
    && /brandDropOpen:\s*false/.test(js)
    && /brandDropOpen:\s*true/.test(js)
    && /brandDropOpen:\s*false/.test(hideBlock)
    && /\.brand-row\s*\{[^}]*flex-direction:\s*column/.test(css)
    && /\.bd-handle-up\s+\.bd-handle-chev/.test(css)
    && panelSameCard
    && /\.brand-row \.bd-item\s*\{/.test(css)
    && /\.brand-row \.bd-item-on\s*\{/.test(css);
  return stripOk && bigCard && innerFlat && handleNoCard && boxOk;
}

// G15 用户提交日志（v1.5.88）：所有人「我的 → 提交日志」→ 云函数 submitLog → 企微「用户日志推送」Webhook；
//     通知设置新增日志推送链接编辑入口（onWhLog / wecomWebhooks.log / 保存与测试都带 log）
function logSubmitOk(cloudSrc, appSrc, cloudUtil, applogSrc, mineJs, mineWxml, notifyWxml, notifyJs) {
  const cloudOk = /log:\s*pick\(w\.log\)/.test(cloudSrc)
    && /action === 'submitLog'/.test(cloudSrc)
    && /Array\.isArray\(event\.logs\)/.test(cloudSrc)
    && /pushWecom\(wh\.log/.test(cloudSrc)
    && /wecomSavedMap:\s*\{[^}]*log:\s*!!wh\.log/.test(cloudSrc)
    && /\['order',\s*'shortage',\s*'cert',\s*'customer',\s*'log'\]/.test(cloudSrc)
    && /key:\s*'log',\s*md:/.test(cloudSrc);
  const logUtilOk = /function install\s*\(/.test(applogSrc) && /function record\s*\(/.test(applogSrc)
    && /function recent\s*\(/.test(applogSrc)
    && /module\.exports\s*=\s*\{[^}]*install[^}]*recent/.test(applogSrc)
    && /key=\*\*\*/.test(applogSrc) && /MAX\s*=\s*80/.test(applogSrc);
  const appOk = /applog\.install\(\)/.test(appSrc) && /applog\.record\('error'/.test(appSrc)
    && /onUnhandledRejection/.test(appSrc) && /applog\.record\('cloudfail'/.test(cloudUtil);
  // v1.5.111：提交日志入口移入「通用设置」——我的页挂 goSettings 入口卡，设置页承载 submitLogs
  const mineOk = /const applog = require\('\.\.\/\.\.\/utils\/applog'\)/.test(mineJs)
    && /goSettings\s*\(\s*\)\s*\{/.test(mineJs)
    // v1.5.118：入口已收进「我的公司」下方的菜单行，class 改为 menu-item settings-entry
    // （旧 .log-entry 带 24rpx 横向内边距会让该行与其它菜单项不对齐，必须避让）
    && /class="[^"]*\bsettings-entry\b[^"]*"[^>]*bindtap="goSettings"/.test(mineWxml)
    && /goSettings/.test(mineWxml);
  // v1.5.114：日志与「发给开发者」合并到同一张卡，提交按钮承载 bindtap（点卡片中间不再误触）
  const settingsOk = /async submitLogs\s*\(\s*\)/.test(settingsJs)
    && /callFunction\('notifyAdmin',\s*\{\s*action:\s*'submitLog'/.test(settingsJs)
    && /class="[^"]*log-entry[^"]*"[\s\S]{0,3000}?bindtap="submitLogs"/.test(settingsWxml);
  const mineOkAll = mineOk && settingsOk;
  const notifyOk = /bindinput="onWhLog"/.test(notifyWxml)
    && /wecomWebhooks\.log/.test(notifyWxml)
    && /log:\s*''/.test(notifyJs)
    && /onWhLog\(e\)/.test(notifyJs)
    && /\['order',\s*'shortage',\s*'cert',\s*'customer',\s*'log'\]/.test(notifyJs)
    && /用户日志推送/.test(notifyWxml);
  return cloudOk && logUtilOk && appOk && mineOkAll && notifyOk;
}

// G16 首页库存条（v1.5.88）：去掉「定时同步未运行」提醒行，只留快照时间 + 刷新按钮
function stockBarCleanOk(wxml) {
  return /库存快照 \{\{stockAtText\}\}/.test(wxml)
    && /bindtap="refreshStock"/.test(wxml)
    && !/stockCronNote/.test(wxml)
    && !/showCronHelp/.test(wxml)
    && !/定时同步未运行/.test(wxml);
}

// G17 客户与授权待认证角标口径一致：pendingCounts 只统计非管理员账号（管理员不算客户、页面不展示）
function pendingCertConsistentOk(cfSrc, customersJs) {
  return /'certApply\.status':\s*'pending'/.test(cfSrc)
    && /field\(\{\s*role:\s*true\s*\}\)\.limit\(100\)/.test(cfSrc)
    && /u\.role !== 'admin'/.test(cfSrc)
    && /const pendingCertCount = allRegRows\.filter\(function \(r\) \{ return r\.certPending; \}\)\.length;/.test(customersJs);
}

// G11 全页玻璃同步（详情 / 购物车 / 订单列表 / 我的）
function otherPagesGlassOk(cartWxml, cartCss, mineWxml, mineWxss, detailWxml, detailWxss, orderWxml, orderWxss) {
  const cartOk = /class="glass-bg"/.test(cartWxml)
    && /\.cart-item\s*\{[^}]*var\(--glass-card\)/.test(cartCss)
    && /\.cart-item\s*\{[^}]*var\(--glass-border\)/.test(cartCss)
    && (/\.footer\s*\{[^}]*background:\s*var\(--glass-card\)/.test(cartCss)
      || /\.footer\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.42\)/.test(cartCss))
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
    && (/\.footer\s*\{[^}]*background:\s*var\(--glass-card\)/.test(detailWxss)
      || /\.footer\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.42\)/.test(detailWxss))
    && /\.footer\s*\{[^}]*backdrop-filter:\s*blur\(20px\)/.test(detailWxss);
  const orderOk = /class="glass-bg"/.test(orderWxml)
    && /\.olist \.o-card\s*\{[^}]*var\(--glass-card\)/.test(orderWxss)
    && /\.olist \.o-card\s*\{[^}]*var\(--glass-border\)/.test(orderWxss)
    && /\.toolbar\s*\{[^}]*backdrop-filter:\s*blur\(20px\)/.test(orderWxss)
    && /\.search-bar2\s*\{[^}]*var\(--glass-border\)/.test(orderWxss);
  return cartOk && mineOk && detailOk && orderOk;
}

// G13 「我的」待处理角标
function todoBadgesOk(cfSrc, todosSrc, tabJs, tabWxml, mineWxml, mineJs, mineWxss) {
  const cfOk = /exports\.main\s*=/.test(cfSrc)
    && /collection\('orders'\)/.test(cfSrc)
    && /erpStatus:\s*_\.neq\('synced'\)/.test(cfSrc)
    && /status:\s*'pending'/.test(cfSrc)
    && /status:\s*_\.in\(\['pending',\s*'shipped'\]\)/.test(cfSrc)
    && /collection\('quotation'\)\.where\(\{\s*_openid:\s*OPENID,\s*status:\s*'draft'\s*\}\)\.count\(\)/.test(cfSrc)
    && /'certApply\.status':\s*'pending'/.test(cfSrc)
    && /u && u\.role !== 'admin'/.test(cfSrc)
    && /\.count\(\)/.test(cfSrc);
  const todosOk = /callFunction\('pendingCounts'/.test(todosSrc)
    && /function sync\s*\(force\)/.test(todosSrc)
    && /function currentBadges\s*\(\)/.test(todosSrc)
    && /function onChange\s*\(fn\)/.test(todosSrc)
    && /function recompute\s*\(\)/.test(todosSrc)
    && /< 2000/.test(todosSrc)
    && /tabTotal\s*=/.test(todosSrc)
    && /adminView \? 0 : myOrders/.test(todosSrc)
    && /adminView \? adminOrders : 0/.test(todosSrc)
    && /module\.exports\s*=\s*\{[^}]*sync[^}]*currentBadges[^}]*onChange[^}]*recompute/.test(todosSrc);
  const tabOk = /todos\.onChange\(/.test(tabJs)
    && /refreshTodoBadge\s*\(\)/.test(tabJs)
    && /todos\.sync\(\)/.test(tabJs)
    && /todos\.currentBadges\(\)/.test(tabJs)
    && /wx:if="\{\{index === 3 && todoBadge\}\}"/.test(tabWxml);
  const mineOk = /badgeOrders:\s*0/.test(mineJs) && /badgeQuotes:\s*0/.test(mineJs)
    && /badgeAdminOrders:\s*0/.test(mineJs) && /badgeAdminCert:\s*0/.test(mineJs)
    && /applyTodos\s*\(\)/.test(mineJs)
    && /todos\.sync\(\)/.test(mineJs)
    && /todos\.recompute\(\)/.test(mineJs)
    && /wx:if="\{\{badgeOrders > 0\}\}"\s+class="menu-badge"/.test(mineWxml)
    && /wx:if="\{\{badgeQuotes > 0\}\}"\s+class="menu-badge"/.test(mineWxml)
    && /wx:if="\{\{badgeAdminOrders > 0\}\}"\s+class="menu-badge"/.test(mineWxml)
    && /wx:if="\{\{badgeAdminCert > 0\}\}"\s+class="menu-badge"/.test(mineWxml)
    && /\.menu-badge\s*\{[^}]*background:\s*#DC2626/.test(mineWxss)
    && /\.mi-r\s*\{/.test(mineWxss);
  return cfOk && todosOk && tabOk && mineOk;
}

// G14 首页弹窗入口：商品管理 → 通知设置
function popupEntryMovedOk(productsWxml, productsJs, notifyWxml, notifyJs) {
  return !/goHomePopup/.test(productsWxml)
    && !/goHomePopup\s*\(/.test(productsJs)
    && !/>首页弹窗</.test(productsWxml)
    && /<text class="sec-title">④ 首页弹窗<\/text>/.test(notifyWxml)
    && /bindtap="goHomePopup"/.test(notifyWxml)
    && /goHomePopup\s*\(\)\s*\{[^}]*\/pages\/admin\/popup\/popup/.test(notifyJs);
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

t('G3 自定义 Tab Bar：玻璃胶囊 + 水滴滑块（拉伸/拖尾/spring/瞬移关过渡）+ 高亮只在滑块 + 双角标挂在底部按钮右上角', () => {
  ok(glassTabBarOk(tabWxml, tabWxss, tabJs), '玻璃 Tab Bar / 水滴滑块 / 角标结构不达标');
});

t('G4 四栏选中同步：单页面宿主按 _tabIdx 统一调 selectTab（0 产品 / 1 AI配单 / 2 购物车 / 3 我的，v1.6.2）', () => {
  // v1.5.136：三个视图同处一页 —— 宿主 _showTab 统一调 tb.selectTab(_tabIdx(key))，
  // 组件内原 onShow 仍可调用 tb.selectTab(1/2)（幂等）兜底。
  ok(/tb\.selectTab\(this\._tabIdx\(key\)\)/.test(idxJs), '宿主 _showTab 未按栏位调 selectTab');
  ok(/_tabIdx\(key\)\s*\{\s*return key === 'ai' \? 1 : \(key === 'cart' \? 2 : \(key === 'mine' \? 3 : 0\)\);/.test(idxJs), '_tabIdx 栏位映射不是 0/1/2/3（v1.6.2 AI配单 1）');
  ok(selectedSynced(cartJs, 2), '购物车组件 onShow 未调 selectTab(2)');
  ok(selectedSynced(mineJs, 3), '我的组件 onShow 未调 selectTab(3)');
});

t('G5 角标实时化：cart 订阅 onCartBadgeChange + 触发事件 + 购物车页 syncTabBadge', () => {
  ok(badgeSelfDrawn(tabJs, cardJs, idxWxml, idxJs, cartJs, cartUtil), '自定义 Tab Bar 购物车角标实时链路断了');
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

t('G9 三栏切换：进场动画暂关（ENABLE_ENTER=false + 提前 return），三页挂点 / 关键帧 / mark 链路保留', () => {
  ok(exists('utils/tab-transition.js'), 'utils/tab-transition.js 缺失');
  ok(tabTransitionOk(appWxss, tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, utilTabTransition), '三栏切换链路不完整或进场动画未关闭');
});

t('G10 品牌区：整个品牌区一张大玻璃卡 + 横排品牌条保留 + 整框下拉，下拉箭头不单独成卡', () => {
  ok(brandDropdownOk(idxWxml, idxWxss, idxJs), '品牌大卡 / 品牌横列 / 下拉结构或逻辑不达标');
});

t('G11 全页玻璃同步：详情 / 购物车 / 订单列表 / 我的 都有玻璃底与玻璃卡', () => {
  ok(otherPagesGlassOk(cartWxml, cartWxss, mineWxml, mineWxss, detailWxml, detailWxss, orderWxml, orderWxss), '有页面还没接入玻璃底/玻璃卡片');
});

t('G12 反向注入：旧透明度 / 缺滑块 / 选中态抢底 / 关 custom / 缺 selected / 实底白卡 / 旧品牌结构必须被拒', () => {
  ok(!glassCardMoreTransparent('--glass-card: linear-gradient(180deg, rgba(255, 255, 255, 0.52) 0%, rgba(255, 255, 255, 0.28) 100%);'), '判据失效：上一版卡片透明度（.52/.28）竟然通过');
  ok(!glassCardMoreTransparent('--glass-card: #fff;'), '判据失效：纯白卡竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.replace('background: var(--glass-card)', 'background: linear-gradient(180deg, rgba(255, 255, 255, 0.72) 0%, rgba(255, 255, 255, 0.44) 100%)'), tabJs), '判据失效：旧 Tab Bar 透明底（0.72/0.44）竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.replace(/\.gt-drop-in\s*\{[^}]*\}/, function (block) {
    return block.replace('background: var(--color-primary-bg)', 'background: linear-gradient(180deg, rgba(37, 99, 235, 0.16) 0%, rgba(37, 99, 235, 0.08) 100%)');
  }), tabJs), '判据失效：旧选中态透明度（0.16/0.08）竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.replace('.gt-on {\n  color: var(--color-primary);\n}', '.gt-on {\n  background: var(--color-primary-bg);\n  color: var(--color-primary);\n}'), tabJs), '判据失效：.gt-on 又自己铺底竟然通过');
  ok(!glassTabBarOk(tabWxml.replace('gt-drop-track', 'gt-track-x'), tabWxss, tabJs), '判据失效：删掉水滴滑块竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.replace('scale(1.16, 0.82)', 'scale(1, 1)'), tabJs), '判据失效：水滴不再拉伸（变回硬切）竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.replace('top: 0;\n  right: 12rpx;', 'top: -12rpx;\n  right: -20rpx;'), tabJs), '判据失效：角标退回图标右上角竟然通过');
  const oldBadgeWxml = tabWxml.replace('</view>\n      <!-- 角标挂在**底部按钮（.gt-item）的右上角**，不是图标右上角（v1.5.88）；有商品/待处理才出现 -->', '<text class="gt-badge">9</text></view>');
  ok(!glassTabBarOk(oldBadgeWxml, tabWxss, tabJs), '判据失效：角标塞回图标里竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss, tabJs.replace('selectTab(idx)', 'setSelected(idx)')), '判据失效：tab bar 去掉 selectTab 竟然通过');
  ok(!tabBarConfigOk(Object.assign({}, appJson, { tabBar: Object.assign({}, appJson.tabBar, { custom: false }) })), '判据失效：custom:false 竟然通过');
  ok(!selectedSynced(idxJs.replace('selectTab(0)', 'selectTab(9)'), 0), '判据失效：selected 错位竟然通过');
  ok(!cardGlassOk(cardWxss.replace('var(--glass-card)', '#fff')), '判据失效：商品卡退回 #fff 实底竟然通过');
  ok(!clearanceOk(cartWxss.replace(/calc\(144rpx \+ env\(safe-area-inset-bottom, 0rpx\)\)/, '16rpx'), mineWxss, idxWxss), '判据失效：购物车底部未让位竟然通过');
  ok(!badgeSelfDrawn(tabJs, cardJs.split("triggerEvent('cartchange'").join("triggerEvent('x'"), idxWxml, idxJs, cartJs, cartUtil), '判据失效：角标事件断链竟然通过');
  ok(!badgeSelfDrawn(tabJs, cardJs, idxWxml, idxJs, cartJs, cartUtil.replaceAll('onCartBadgeChange', 'onX')), '判据失效：cart 实时订阅缺失竟然通过');
  ok(!glassTabBarOk(tabWxml, tabWxss.split('--radius-card: 16rpx').join('/* removed */'), tabJs), '判据失效：Tab Bar 缺局部令牌（会退化成直角）竟然通过');
  ok(!tabTransitionOk(appWxss.replaceAll('tab-enter-right', 'x'), tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, utilTabTransition), '判据失效：去掉进场类竟然通过');
  ok(!tabTransitionOk(appWxss, tabJs, idxJs, cartJs, mineJs, idxWxml, cartWxml, mineWxml, utilTabTransition.replace('if (!ENABLE_ENTER) return;', '')), '判据失效：进场动画开关移除（又播出生硬动画）竟然通过');
  ok(!tabTransitionOk(appWxss, tabJs, idxJs.replace('tabTransition.applyEnter(this);', ''), cartJs, mineJs, idxWxml, cartWxml, mineWxml, utilTabTransition), '判据失效：首页拆掉 applyEnter 挂点竟然通过');
  ok(!otherPagesGlassOk(cartWxml.replace('class="glass-bg"', ''), cartWxss, mineWxml, mineWxss, detailWxml, detailWxss, orderWxml, orderWxss), '判据失效：购物车缺晕染底竟然通过');
  ok(!brandDropdownOk(idxWxml.replace(/<view class="brand-row[^"]*"[\s\S]*?bindtap="toggleBrandDrop"[^>]*>/, '<view class="brand-old">'), idxWxss, idxJs), '判据失效：缺下拉容器竟然通过');
  ok(!brandDropdownOk(idxWxml.replace(/<scroll-view class="brand-strip"[\s\S]*?<\/scroll-view>/, ''), idxWxss, idxJs), '判据失效：删掉原横排品牌条竟然通过');
  ok(!brandDropdownOk(idxWxml.replace(/<view class="brand-row[^"]*"[\s\S]*?bindtap="toggleBrandDrop"[^>]*>/, '<view class="brand-row snow-top">'), idxWxss, idxJs), '判据失效：品牌框不能点按展开竟然通过');
  ok(!brandDropdownOk(idxWxml.replace('catchtap="onBrandTap"', 'bindtap="onBrandTap"'), idxWxss, idxJs), '判据失效：品牌卡不再 catchtap（点卡会误触发下拉）竟然通过');
  ok(!brandDropdownOk(idxWxml.replace('<view class="bd-handle', '<view class="bd-trigger-slot"><view class="bd-trigger">旧</view></view><view class="bd-handle'), idxWxss, idxJs), '判据失效：右侧旧「品牌列表」按钮回归竟然通过');
  ok(!brandDropdownOk(idxWxml.replaceAll('bindtouchmove="onBrandTouchMove"', ''), idxWxss, idxJs), '判据失效：品牌框去掉下拉手势竟然通过');
  ok(!brandDropdownOk(idxWxml, idxWxss.replace('background: var(--glass-card);\n  border: 2rpx solid var(--glass-border);\n  box-shadow: var(--glass-highlight), var(--glass-shadow);\n  -webkit-backdrop-filter: blur(18px) saturate(160%);', 'background: transparent;'), idxJs), '判据失效：品牌区没有大玻璃卡竟然通过');
  ok(!brandDropdownOk(idxWxml, idxWxss.replace(/\.bd-handle \{[\s\S]*?\n\}/, '.bd-handle { background: linear-gradient(180deg, rgba(255,255,255,0.46) 0%, rgba(255,255,255,0.22) 100%); border: 2rpx solid var(--glass-border); box-shadow: 0 6rpx 14rpx rgba(30,58,138,0.08); backdrop-filter: blur(16px); }'), idxJs), '判据失效：下拉箭头又单独做成小卡片竟然通过');
  ok(!brandDropdownOk(idxWxml, idxWxss.replace(/(\.brand-row \.bd-panel\s*\{[^}]*?)background:\s*transparent;/, '$1background: linear-gradient(180deg, rgba(255,255,255,0.92) 0%, rgba(255,255,255,0.78) 100%);'), idxJs), '判据失效：面板又自带第二张卡的底色竟然通过');
  ok(!brandDropdownOk(idxWxml, idxWxss.replace('z-index: 10;\n  background: var(--mask-soft);', 'z-index: 1;\n  background: var(--mask-soft);'), idxJs), '判据失效：遮罩又画回卡面之上（展开时卡面被压暗）竟然通过');
  ok(!brandDropdownOk(idxWxml.replaceAll('bd-closing', 'bd-x'), idxWxss, idxJs), '判据失效：面板收起不再播向上缩回动画（瞬间消失）竟然通过');
  ok(!brandDropdownOk(idxWxml.replaceAll('bd-drag', 'bd-x'), idxWxss, idxJs), '判据失效：面板拖拽不再跟手（松手才跳位）竟然通过');
});

t('G13 「我的」待处理角标：pendingCounts 只 count + todos 换算 + 我的页四张卡片角标 + Tab 角标', () => {
  ok(existsRepo('cloudfunctions/pendingCounts/index.js'), 'cloudfunctions/pendingCounts/index.js 缺失');
  ok(todoBadgesOk(pendingCf, todosSrc, tabJs, tabWxml, mineWxml, mineJs, mineWxss), '「我的」待处理角标链路不完整');
  // 反向注入：去掉管理员认证待审计数 / 我的页少一张卡片角标 必须被拒
  ok(!todoBadgesOk(pendingCf.replace("'certApply.status': 'pending'", "'certApply.status': 'x'"), todosSrc, tabJs, tabWxml, mineWxml, mineJs, mineWxss), '判据失效：云端漏认证待审计数竟然通过');
  ok(!todoBadgesOk(pendingCf, todosSrc, tabJs, tabWxml, mineWxml.replace('badgeAdminCert > 0', 'badgeX > 0'), mineJs, mineWxss), '判据失效：我的页少一张卡片角标竟然通过');
  ok(!todoBadgesOk(pendingCf, todosSrc.replace('adminView ? 0 : myOrders', '0'), tabJs, tabWxml, mineWxml, mineJs, mineWxss), '判据失效：todos 身份换算丢失竟然通过');
});

t('G14 首页弹窗入口：商品管理已移除，通知设置已接入', () => {
  ok(popupEntryMovedOk(productsWxml, productsJs, notifyWxml, notifyJs), '首页弹窗入口迁移不完整');
  ok(!popupEntryMovedOk(productsWxml, productsJs, notifyWxml.replace('bindtap="goHomePopup"', 'bindtap="x"'), notifyJs), '判据失效：通知设置缺入口竟然通过');
});

t('G15 提交日志：所有人我的页入口 → 云函数 submitLog → 企微「用户日志推送」；通知设置可编辑日志推送链接', () => {
  ok(exists('utils/applog.js'), 'utils/applog.js 缺失');
  ok(logSubmitOk(notifyCf, appJs, cloudUtil, applogJs, mineJs, mineWxml, notifyWxml, notifyJs), '提交日志链路或日志推送链接编辑入口不完整');
  // 反向注入：拆掉云端日志 Webhook / 我的页提交入口 / 通知设置日志输入框 / 通知设置保存 log 字段 必须被拒
  ok(!logSubmitOk(notifyCf.replace('log: pick(w.log)', 'log: ""'), appJs, cloudUtil, applogJs, mineJs, mineWxml, notifyWxml, notifyJs), '判据失效：云端缺日志推送配置竟然通过');
  ok(!logSubmitOk(notifyCf.replace("action === 'submitLog'", "action === 'x'"), appJs, cloudUtil, applogJs, mineJs, mineWxml, notifyWxml, notifyJs), '判据失效：云端缺 submitLog 动作竟然通过');
  // v1.5.111：submitLogs 移到设置页 —— 这里改为「我的页缺 goSettings 入口」注入
  ok(!logSubmitOk(notifyCf, appJs, cloudUtil, applogJs, mineJs.replace(/goSettings\s*\(\)\s*\{[^}]*\},/, ''), mineWxml.replace(/bindtap="goSettings"/, 'bindtap="noop"'), notifyWxml, notifyJs), '判据失效：我的页缺通用设置入口竟然通过');
  // v1.5.111：submitLogs 移到设置页 —— 「我的页缺日志入口」注入改为挖掉设置页的 submitLogs
  ok(!logSubmitOk(notifyCf, appJs, cloudUtil, applogJs, mineJs, settingsWxml.replace(/bindtap="submitLogs"/, 'bindtap="x"'), notifyWxml, notifyJs), '判据失效：设置页缺提交日志入口竟然通过');
  ok(!logSubmitOk(notifyCf, appJs, cloudUtil, applogJs, mineJs, mineWxml, notifyWxml.replace('bindinput="onWhLog"', 'bindinput="x"'), notifyJs), '判据失效：通知设置缺日志推送链接输入框竟然通过');
  ok(!logSubmitOk(notifyCf, appJs, cloudUtil, applogJs, mineJs, mineWxml, notifyWxml, notifyJs.replaceAll("'log'", "'x'")), '判据失效：保存逻辑漏掉 log 竟然通过');
});

t('G16 首页库存条：去掉定时同步未运行提醒，只留快照时间 + 刷新按钮', () => {
  ok(stockBarCleanOk(idxWxml), '首页库存条仍带着定时同步提醒或缺失快照时间/刷新按钮');
  ok(!stockBarCleanOk(idxWxml.replace('bindtap="refreshStock"', '')), '判据失效：缺刷新按钮竟然通过');
  ok(!stockBarCleanOk(idxWxml.replace('库存快照 {{stockAtText}}', '库存快照 {{x}}')), '判据失效：缺快照时间竟然通过');
  ok(!stockBarCleanOk(idxWxml.replace('</block>', '<text class="stock-bar-sub">{{stockCronNote}}</text></block>')), '判据失效：恢复定时同步提醒竟然通过');
});

t('G17 客户与授权：待认证角标只统计非管理员（与页面待认证分栏口径一致，不出现假角标）', () => {
  ok(pendingCertConsistentOk(pendingCf, customersJs), '待认证角标口径仍包含管理员或与客户页不一致');
  ok(!pendingCertConsistentOk(pendingCf.replace("u.role !== 'admin'", 'true'), customersJs), '判据失效：管理员认证申请仍计入竟然通过');
  // 注册客户卡片经手人按钮已取消（经手人统一从 ERP 抓取）
  ok(!/bindtap="openHandler"/.test(customersWxml) && !/openHandler\s*\(e\)/.test(customersJs), '客户卡片仍残留经手人按钮');
});

t('G18 三级/二级页面玻璃铺开：订单/报价/通知/地址/公司/认证/后台各页均有晕染底 + 玻璃卡或玻璃底栏', () => {
  const pages = [
    'pages/order/confirm', 'pages/order/detail', 'pages/order/pick', 'pages/order/ship', 'pages/order/success',
    'pages/quote/generate', 'pages/quote/list', 'pages/quote/preview', 'pages/quote/share',
    'pages/notify/wechat', 'pages/notify/wecom',
    'pages/mine/edit', 'pages/mine/addresses', 'pages/company/company', 'pages/auth/apply',
    'pages/admin/customers', 'pages/admin/erp', 'pages/admin/import', 'pages/admin/notify',
    'pages/admin/popup/popup', 'pages/admin/prices/prices', 'pages/admin/products/edit',
    'pages/admin/products/products', 'pages/admin/zip-images/index'
  ];
  const pageGlassOk = (wxml, wxss) => /class="glass-bg"/.test(wxml)
    && /var\(--glass-card(-strong)?\)/.test(wxss)
    && /z-index:\s*1/.test(wxss);
  for (const p of pages) {
    const wxml = read(p + '.wxml');
    const wxss = read(p + '.wxss');
    ok(pageGlassOk(wxml, wxss), p + ' 未接入液态玻璃（缺 .glass-bg / 玻璃卡 / 内容层级）');
  }
  // 反向注入：抽掉任一项必须被拒
  ok(!pageGlassOk(read('pages/order/detail.wxml').replace('class="glass-bg"', 'class="x"'), read('pages/order/detail.wxss')), '判据失效：缺晕染底竟然通过');
  ok(!pageGlassOk(read('pages/admin/customers.wxml'), read('pages/admin/customers.wxss').replace(/var\(--glass-card(?:-strong)?\)/g, '#fff')), '判据失效：实底白卡竟然通过');
  ok(!pageGlassOk(read('pages/mine/addresses.wxml'), read('pages/mine/addresses.wxss').replace(/z-index:\s*1/g, 'z-index: auto')), '判据失效：缺内容层级竟然通过');
});

t('G19 底部滑块时序（v1.5.91）：权威选中栏位 + 按目标认领过渡 + 首帧开播 + 280ms 短滑 + 动画播完才点亮 + 离页藏滑块', () => {
  const timingOk = (util, js, css, wxml) => /function current\s*\(/.test(util)
    && /function claim\s*\(/.test(util)
    && /Number\(toIdx\) !== tr\.to/.test(util)          // 只有目标栏位那一页能认领，错页/过期作废
    && /tr\.path === pagePath/.test(util)                // 还要对得上目标页路径，预加载页抢不走
    && /currentIdx = to;/.test(util)                    // 点下即把权威选中态归到目标栏
    && /module\.exports\s*=\s*\{[^}]*claim/.test(util)
    && /tabTransition\.current\(\)/.test(js)
    && /tabTransition\.claim\(to, this\._ownPath\(\)\)/.test(js)
    && /tabTransition\.mark\(from, idx, tabHost\.HOST_URL\)/.test(js)
    && /attached\(\)\s*\{[\s\S]{0,500}this\._tryStart\(to\)/.test(js)  // 首帧开播，不等 onShow
    && !/tabTransition\.mark\(Number\(this\.data\.selected\)/.test(js)   // 旧版错值起点已废弃
    && /onDropLanded/.test(js)                          // v1.5.91 点亮由动画播完事件驱动
    && /bindanimationend="onDropLanded"/.test(wxml)     // WXML 挂上动画结束回调
    && /Date\.now\(\) - \(this\._slideAt \|\| 0\) < 240/.test(js)  // v1.5.93 伪事件守卫：点亮不早于滑行大半程
    && /this\._slideT1 = setTimeout\(\(\) => this\._settle\(to\), 400\)/.test(js)  // 兜底从渲染层开播起算（setData 回调内），不再从 JS 时间起算
    && /dropHidden:\s*true/.test(js)                    // 离页藏滑块，缓存页回显不许先画终位
    && /transition:\s*transform 280ms cubic-bezier\(/.test(css)
    && /animation-duration:\s*280ms/.test(css);
  ok(timingOk(utilTabTransition, tabJs, tabWxss, tabWxml), '底部滑块时序仍可能串栏/慢半拍/选中先到位：检查 current/claim/首帧开播/280ms/动画点亮/离页藏滑块');
  // 反向注入自我校验
  ok(!timingOk(utilTabTransition.replace('Number(toIdx) !== tr.to', 'false'), tabJs, tabWxss, tabWxml), '判据失效：错页也能认领过渡竟然通过');
  ok(!timingOk(utilTabTransition, tabJs.replaceAll('tabTransition.current()', '0'), tabWxss, tabWxml), '判据失效：不读权威选中栏位竟然通过');
  ok(!timingOk(utilTabTransition, tabJs.replace('this._tryStart(to);', ''), tabWxss, tabWxml), '判据失效：attached 不首帧开播竟然通过');
  ok(!timingOk(utilTabTransition, tabJs, tabWxss.replace('animation-duration: 280ms', 'animation-duration: 560ms'), tabWxml), '判据失效：滑行又拖回半秒竟然通过');
  ok(!timingOk(utilTabTransition, tabJs.replaceAll('onDropLanded', 'onX'), tabWxss, tabWxml), '判据失效：点亮改回定时器驱动竟然通过');
  ok(!timingOk(utilTabTransition, tabJs, tabWxss, tabWxml.replace('bindanimationend="onDropLanded"', '')), '判据失效：WXML 拆掉动画结束回调竟然通过');
  ok(!timingOk(utilTabTransition, tabJs.replace(/dropHidden: true/g, 'dropHidden: false'), tabWxss, tabWxml), '判据失效：离页不再藏滑块竟然通过');
  ok(!timingOk(utilTabTransition, tabJs.replace('Date.now() - (this._slideAt || 0) < 240', '0 < 0'), tabWxss, tabWxml), '判据失效：伪事件守卫被拆掉（提前到达的事件也点亮）竟然通过');
  ok(!timingOk(utilTabTransition, tabJs.replace('this._slideT1 = setTimeout(() => this._settle(to), 400)', 'this._slideT1 = setTimeout(() => this._settle(to), 40)'), tabWxss, tabWxml), '判据失效：兜底定时器不等渲染层开播就早早点亮竟然通过');
});

t('G20 交互修正（v1.5.127/128）：按压缩小改为对应区块/按钮自身缩小 / 切页首帧不闪白 / 上滑收起锚点在面板底部', () => {
  const cardWxml = read('components/product-card/product-card.wxml');
  const cardWxss = read('components/product-card/product-card.wxss');
  const themeJs = read('utils/theme.js');
  const appJs = read('app.js');
  const themeJson = JSON.parse(read('theme.json'));

  // ① 商品卡（v1.5.128）：不再缩整卡 —— 按哪个区块/按钮就只缩它自己：
  //    .pc-top（详情区）与加号 .pc-add / 加减 .pc-step 各自挂 tap-scale + hover-class="tap-scale-pressed"；
  //    价格区/空白处不缩小；卡片根节点不挂 hover-class，也不再保留 JS 按压状态。
  //    组件样式隔离，app.wxss 的 .tap-scale 进不来 → 组件 wxss 必须本地声明基类与按下态（按钮单独放大到 0.9）。
  const pressOk = (wxml, css, js) => {
    const topTag = (wxml.match(/<view class="pc-top[^>]*>/) || [''])[0];
    const addTag = (wxml.match(/<view wx:if="\{\{cartQty === 0\}\}" class="pc-add[^>]*>/) || [''])[0];
    const stepTags = wxml.match(/<view class="pc-step[^>]*>/g) || [];
    const bottomTag = (wxml.match(/<view class="pc-bottom[^>]*>/) || [''])[0];
    const actionTag = (wxml.match(/<view class="pc-action[^>]*>/) || [''])[0];
    return /<view class="pc-card">/.test(wxml)
      && !/<view class="pc-card[^"]*"[^>]*hover-class=/.test(wxml)
      && !/card-tap-pressed|cardPressed|onPressStart|onPressMove|onPressEnd/.test(wxml + css + js)
      && /class="pc-top[^"]*\btap-scale\b[^"]*"/.test(topTag) && /hover-class="tap-scale-pressed"/.test(topTag)
      && /class="pc-add[^"]*\btap-scale\b[^"]*"/.test(addTag) && /hover-class="tap-scale-pressed"/.test(addTag)
      && stepTags.length === 2 && stepTags.every((t) => /\btap-scale\b/.test(t) && /hover-class="tap-scale-pressed"/.test(t))
      && !/tap-scale/.test(bottomTag) && !/tap-scale/.test(actionTag)
      && /hover-class="tap-bg-pressed"/.test(bottomTag)
      && /\.tap-scale\s*\{[^}]*transition:\s*transform/.test(css)
      && /\.tap-scale-pressed\s*\{[^}]*transform:\s*scale\(0\.97\)/.test(css)
      && /\.pc-top\.tap-scale-pressed\s*\{[^}]*opacity:\s*0\.9/.test(css)
      && /\.pc-add\.tap-scale-pressed,\s*\n\.pc-step\.tap-scale-pressed\s*\{[^}]*transform:\s*scale\(0\.9\)/.test(css);
  };
  ok(pressOk(cardWxml, cardWxss, cardJs), '商品卡按压反馈不对：应为详情区/加减按钮各自缩小，不缩整卡、价格区不缩');
  ok(!pressOk(cardWxml, cardWxss, cardJs.replace(/onPriceTap\(\) \{\}/, 'onPriceTap() {}\n    onPressStart() {}')), '判据失效：旧 JS 按压状态残留竟然通过');
  ok(!pressOk(cardWxml, cardWxss.replace(/\.pc-add\.tap-scale-pressed[\s\S]*?scale\(0\.9\);\s*\}/, ''), cardJs), '判据失效：加减按钮无 0.9 缩小样式竟然通过');
  ok(!pressOk(cardWxml, cardWxss.replace(/\.tap-scale\s*\{/, '.tap-scale-x {'), cardJs), '判据失效：组件内没声明基类过渡竟然通过');
  ok(!pressOk(cardWxml.replace(/(<view wx:if="\{\{cartQty === 0\}\}" class="pc-add[^>]*?hover-class=")tap-scale-pressed/, '$1tap-bg-pressed'), cardWxss, cardJs), '判据失效：加号没挂自身缩小竟然通过');
  ok(!pressOk(cardWxml.replace('<view class="pc-card">', '<view class="pc-card" hover-class="card-tap-pressed">'), cardWxss, cardJs), '判据失效：整卡缩放回潮竟然通过');

  // ② 切页不闪白：base app.wxss 不写死日间底色变量/渐变（v1.5.139：改由 page-meta 内联主题变量 + @media 暗色提供）；
  //    原生导航栏/窗口底色随当前主题同步；首帧 data 就带主题变量
  const dayBgLeakOk = (css) => {
    const base = css.split('@media (prefers-color-scheme: dark)')[0];
    return !/#E9EEF8|#C2D8FF|#DCC8FF|#BFF0E5/.test(css)
      && !/--page-bg-solid:\s*#E9EEF8/.test(css)
      && !/--glass-bg-image:\s*radial-gradient/.test(base)
      && !/background-image:\s*var\(--glass-bg-image/.test(base)
      && !/background-color:\s*var\(--color-bg\)/.test(base)
      && /\.glass-bg\s*\{[^}]*background-color:\s*var\(--page-bg-solid,\s*transparent\)/.test(css)
      && /\.glass-bg\s*\{[^}]*background-image:\s*var\(--glass-bg-image,\s*none\)/.test(css);
  };
  const flashOk = (app, themeCss, thJs, appJ, tj, tab, idx) => dayBgLeakOk(themeCss)
    && /function applyNativeChrome\s*\(\s*\)/.test(thJs)
    && /setNavigationBarColor/.test(thJs) && /setBackgroundColor/.test(thJs)
    && /notify\s*\(\s*\)\s*\{[\s\S]{0,120}applyNativeChrome\(\)/.test(thJs)
    && /themeStyle:\s*pageStyle\(\)/.test(thJs)
    && /applyNativeChrome\(\);[\s\S]{0,120}if \(prevOnShow\)/.test(thJs)
    && /theme\.applyNativeChrome\(\)/.test(appJ)
    && /themeStyle:\s*INIT_THEME_STYLE/.test(tab)
    && tj.light && tj.dark && tj.light.bgColor === '#E9EEF8' && tj.dark.bgColor === '#0C1526'
    && /class="glass-bg"/.test(idx);
  ok(flashOk(appWxss, appWxss, themeJs, appJs, themeJson, tabJs, idxWxml), '切页闪白防线缺失：page 底色/原生配色同步/首帧主题变量/theme.json 基色/底栏首帧主题');
  ok(!flashOk(appWxss, appWxss.replace('background-color: var(--page-bg-solid, transparent);', 'background-color: var(--page-bg-solid, #E9EEF8);'), themeJs, appJs, themeJson, tabJs, idxWxml), '判据失效：.glass-bg 落回日间浅色兜底竟然通过');
  ok(!flashOk(appWxss, appWxss, themeJs, appJs, { light: { bgColor: '#ffffff' }, dark: themeJson.dark }, tabJs, idxWxml), '判据失效：浅色窗口底仍是白色竟然通过');
  ok(!flashOk(appWxss, appWxss, themeJs.replace('applyNativeChrome();\n  const s = pageStyle();', 'const s = pageStyle();'), appJs, themeJson, tabJs, idxWxml), '判据失效：主题变化不同步原生配色竟然通过');
  ok(!flashOk(appWxss, appWxss, themeJs, appJs, themeJson, tabJs.replace('themeStyle: INIT_THEME_STYLE', "themeStyle: ''"), idxWxml), '判据失效：底栏首帧主题变量留空竟然通过');

  // ③ 上滑收起锚点与热区在展开面板最底部：把手（.bd-handle）在 DOM 上排到 .bd-reveal 之后，
  //    展开时被面板推到卡片最底部再翻成向上箭头 + 「上滑收起」；不再夹在品牌条与面板之间。
  const anchorOk = (wxml, css) => {
    const revealAt = wxml.indexOf('class="bd-reveal');
    const handleAt = wxml.indexOf('class="bd-handle ');
    const handleTag = handleAt > 0 ? wxml.slice(handleAt, wxml.indexOf('>', handleAt) + 1) : '';
    return revealAt > 0 && handleAt > revealAt
      && /class="bd-handle \{\{brandDropOpen \|\| brandDropClosing \|\| brandDragging \? 'bd-handle-open' : ''\}\}"/.test(handleTag)
      && /catchtouchstart="onBrandTouchStart"/.test(handleTag)
      && /catchtouchmove="onBrandTouchMove"/.test(handleTag)
      && /catchtouchend="onBrandTouchEnd"/.test(handleTag)
      && /class="bd-handle-txt">上滑收起/.test(wxml.slice(handleAt))
      && /\.bd-handle\s*\{[^}]*[\s;{ ]height:\s*40rpx[^}]*min-height:\s*40rpx[^}]*padding:\s*0;/.test(css)
      && /\.bd-handle-open\s*\{[^}]*flex-direction:\s*row[^}]*gap:\s*8rpx/.test(css)
      && !/\.bd-handle-open\s*\{[^}]*(?:height|min-height|padding)\s*:/.test(css)
      && /\.bd-handle-up\s+\.bd-handle-chev,\s*\n\.bd-handle-open\s+\.bd-handle-chev\s*\{[^}]*rotate\(-135deg\)/.test(css);
  };
  ok(anchorOk(idxWxml, idxWxss), '上滑收起锚点/热区不在面板最底部（把手仍在 .bd-reveal 之前，展开后被夹在卡片中间）');
  ok(!anchorOk(idxWxml.replace('class="bd-handle ', 'class="bd-handle-x '), idxWxss), '判据失效：把手类名被改坏竟然通过');
  // 反向注入：把把手挪回面板之前（旧布局）必须被拒
  const oldOrder = idxWxml
    .replace(/<view class="bd-handle [\s\S]*?<\/view>\s*<\/view>\n/, '')
    .replace('<view wx:if="{{brandDropOpen || brandDropClosing}}" class="bd-reveal', '<view class="bd-handle {{brandDropOpen || brandDropClosing || brandDragging ? \'bd-handle-open\' : \'\'}}" catchtouchstart="onBrandTouchStart" catchtouchmove="onBrandTouchMove" catchtouchend="onBrandTouchEnd"><view class="bd-handle-chev"></view><text class="bd-handle-txt">上滑收起</text></view><view wx:if="{{brandDropOpen || brandDropClosing}}" class="bd-reveal');
  ok(!anchorOk(oldOrder, idxWxss), '判据失效：把手放回面板之前（旧布局）竟然通过');
  ok(!anchorOk(idxWxml, idxWxss.replace(/(\.bd-handle\s*\{[^}]*?[\s;{ ])height:\s*40rpx/, '$1height: 24rpx')), '判据失效：底部热区高度丢失竟然通过');
  ok(!anchorOk(idxWxml, idxWxss.replace('.bd-handle-open {\n  flex-direction: row;\n  gap: 8rpx;', '.bd-handle-open {\n  flex-direction: row;\n  gap: 8rpx;\n  min-height: 72rpx;')), '判据失效：展开态把手单独改高（切换时卡高跳动）竟然通过');
});

t('G21 交互收口（v1.5.129~131）：购物车/头像卡不再整卡缩 / 积雪只在首卡 / 切 tab 纯色底兜底', () => {
  // v1.5.136：购物车/我的 视图迁入 components/tab-cart|tab-mine
  const cartW = read('components/tab-cart/tab-cart.wxml');
  const mineW = read('components/tab-mine/tab-mine.wxml');
  const orderW = read('pages/order/list.wxml');
  const genW = read('pages/quote/generate.wxml');
  const addrW = read('pages/mine/addresses.wxml');
  const prodW = read('pages/admin/products/products.wxml');
  const idxCss = read('pages/index/index.wxss');
  const cartCss = read('components/tab-cart/tab-cart.wxss');
  const mineCss = read('components/tab-mine/tab-mine.wxss');
  const appCss = read('app.wxss');
  const themeJs = read('utils/theme.js');
  const appJs = read('app.js');
  const tabJs = read('custom-tab-bar/index.js');

  // ① 卡片按压：购物车条 / 头像主卡根节点不再挂钩整卡缩放；详情区、头像、切换按钮各自 tap-scale
  const cartOk = (w) => /class="cart-item [^"]*"/.test(w)
    && !/class="cart-item[^"]*card-tap/.test(w)
    && !/class="cart-item[^"]*"[^>]*hover-class="card-tap-pressed"/.test(w)
    && /class="ci-top tap-bg tap-scale" catchtap="goDetail"[^>]*hover-class="tap-scale-pressed"/.test(w)
    && /class="step-btn tap-scale"[\s\S]*?hover-class="tap-scale-pressed"/.test(w);
  ok(cartOk(cartW), '购物车仍整卡缩放：根节点须去掉 card-tap/card-tap-pressed，改为 .ci-top 与加减按钮自身缩');
  ok(!cartOk(cartW.replace('class="cart-item ', 'class="cart-item card-tap ')), '判据失效：购物车根节点挂回 card-tap 竟然通过');
  ok(!cartOk(cartW.replace('class="ci-top tap-bg tap-scale"', 'class="ci-top tap-bg"')), '判据失效：购物车详情区没有自身缩放竟然通过');

  const profileOk = (w) => /<view class="profile card snow-top">/.test(w)
    && !/class="profile[^"]*card-tap/.test(w)
    && /class="avatar-wrap [^"]*tap-scale"/.test(w)
    && /class="pa-switch-btn tap-bg tap-scale"[^>]*hover-class="tap-scale-pressed"/.test(w);
  ok(profileOk(mineW), '我的头像主卡仍整卡缩放：根节点须去掉 card-tap，头像/切换按钮各自 tap-scale');
  ok(!profileOk(mineW.replace('<view class="profile card snow-top">', '<view class="profile card snow-top card-tap" hover-class="card-tap-pressed">')), '判据失效：头像主卡挂回整卡缩放竟然通过');

  // ② 积雪只盖每页第一张卡：订单列表第二张及以后不再 snow-top
  const snowOk = (order, gen, addr, prod) => /class="o-card card o-clickable tap-bg \{\{gi === 0 && oi === 0 \? 'snow-top' : ''\}\} card-tap"/.test(order)
    && /wx:for="\{\{dayGroups\}\}" wx:for-index="gi"/.test(order)
    && /wx:for="\{\{item.orders\}\}" wx:for-item="o" wx:for-index="oi"/.test(order)
    && !/class="o-card[^"]*snow-top card-tap"/.test(order)
    && /class="q-item card \{\{index === 0 \? 'snow-top' : ''\}\}"/.test(gen)
    && /class="addr card \{\{index === 0 \? 'snow-top' : ''\}\} card-tap"/.test(addr)
    && /class="card [^"]*\{\{index === 0 \? 'snow-top' : ''\}\} tap-bg card-tap"/.test(prod);
  ok(snowOk(orderW, genW, addrW, prodW), '积雪范围不对：列表里只有第一张卡该积雪（第二张订单卡不能带 snow-top）');
  ok(!snowOk(orderW.replace("gi === 0 && oi === 0 ? 'snow-top' : ''", "gi === 0 ? 'snow-top' : ''"), genW, addrW, prodW), '判据失效：按日期组每张首单都积雪竟然通过');
  ok(!snowOk(orderW.replace("{{gi === 0 && oi === 0 ? 'snow-top' : ''}}", 'snow-top'), genW, addrW, prodW), '判据失效：订单卡写死 snow-top 竟通过');

  // ③ 切 tab 防白闪：纯色底兜底（page/glass-bg/tab 根容器）+ 原生窗口同步提前到启动与 switchTab 之前
  const flashOk = (themeJs, appW, appJ, appJson, tabJs, idxW, cartWx, mineWx) => /'--page-bg-solid: #E9EEF8'/.test(themeJs)
    && /'--page-bg-solid: #0C1526'/.test(themeJs)
    && /--page-bg-solid:\s*#0C1526/.test(appW)
    && !/--page-bg-solid:\s*#E9EEF8/.test(appW.split('@media (prefers-color-scheme: dark)')[0])
    && /\.glass-bg\s*\{[^}]*background-color:\s*var\(--page-bg-solid,\s*transparent\)/.test(appW)
    && /backgroundColorTop"?\s*:\s*["']@bgColor["']/.test(appJson) && /backgroundColorBottom"?\s*:\s*["']@bgColor["']/.test(appJson)
    && /onLaunch\(\)\s*\{[\s\S]{0,260}applyNativeChrome\(\)/.test(appJ)
    && /try \{ themeUtil\.applyNativeChrome\(\); \} catch \(e\) \{\}/.test(tabJs) && !/wx\.switchTab\s*\(/.test(tabJs)
    && /\.container\s*\{[^}]*background-color:\s*var\(--page-bg-solid/.test(idxW)
    && /\.container\s*\{[^}]*background-color:\s*var\(--page-bg-solid/.test(cartWx)
    && /\.mine\s*\{[^}]*background-color:\s*var\(--page-bg-solid/.test(mineWx);
  ok(flashOk(themeJs, appCss, appJs, read('app.json'), tabJs, idxCss, cartCss, mineCss), '切 tab 白闪兜底不足：缺纯色底 / 原生窗口同步提前');
  ok(!flashOk(themeJs.replace("'--page-bg-solid: #0C1526',", ''), appCss, appJs, read('app.json'), tabJs, idxCss, cartCss, mineCss), '判据失效：夜间纯色底缺失竟然通过');
  ok(!flashOk(themeJs, appCss, appJs, read('app.json'), tabJs.replace(/try \{ themeUtil\.applyNativeChrome\(\); \} catch \(e\) \{\}\n\s*/, ''), idxCss, cartCss, mineCss), '判据失效：切页前不同步原生配色竟然通过');
});

t('G22 切页防白闪·根治：page-meta 声明式根背景/窗口底色（空白与 resize 区域）随主题注入所有页面', () => {
  const themeJs = read('utils/theme.js');
  const pages = ['pages/index/index.wxml', 'pages/cart/cart.wxml', 'pages/mine/mine.wxml'];
  const metaOk = (w) => /<page-meta[^>]*page-style="\{\{themePageStyle\}\}"/.test(w)
    && /<page-meta[^>]*root-background-color="\{\{themeRootBg\}\}"/.test(w)
    && /<page-meta[^>]*background-color="\{\{themeWinBg\}\}"/.test(w)
    && /<page-meta[^>]*background-color-top="\{\{themeWinBg\}\}"/.test(w)
    && /<page-meta[^>]*background-color-bottom="\{\{themeWinBg\}\}"/.test(w)
    && /<page-meta[^>]*background-text-style="\{\{themeBgText\}\}"/.test(w)
    && !/page-style="\{\{themeStyle\}\}"/.test(w);
  ok(pages.every((p) => metaOk(read(p))), '切页防白闪：三个 Tab 页 page-meta 缺 root-background-color / 窗口底色声明（空白区仍会露白）');
  ok(!metaOk(read('pages/cart/cart.wxml').replace(/\s+root-background-color="\{\{themeRootBg\}\}"/, '')), '判据失效：缺 root-background-color 竟然通过');
  ok(/function pageChrome\s*\(/.test(themeJs) && /themePageStyle:\s*pageStyle\(\)\s*\+\s*' background-color: '\s*\+\s*c\.rootBg/.test(themeJs)
    && /themeRootBg:\s*c\.rootBg/.test(themeJs) && /themeWinBg:\s*c\.winBg/.test(themeJs)
    && /themeBgText:\s*c\.bgText/.test(themeJs)
    && /themeData\(\)/.test(themeJs)
    && /onChange\(\(\)\s*=>\s*this\.setData\(themeData\(\)\)\)/.test(themeJs)
    && /pageChrome, themed/.test(themeJs), '主题工具未把 page-meta 根背景/窗口底色随主题刷新（切页空白区颜色不跟随夜间）');
});

// v1.5.135：所有 themed 页面统一声明 meta（避免只修三页，其他页进入仍闪白）
t('G22b 全量页面 page-meta 配色统一（30 页全部声明 root-background-color / 窗口底色）', () => {
  const fs = require('fs'), path = require('path');
  const root = path.join(MP, 'pages');
  const out = [];
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (n.endsWith('.wxml')) {
        const s = fs.readFileSync(p, 'utf8');
        if (s.includes('<page-meta')) out.push([p, s]);
      }
    }
  })(root);
  ok(out.length >= 30 && out.every(([, s]) => /root-background-color="\{\{themeRootBg\}\}"/.test(s) && /page-style="\{\{themePageStyle\}\}"/.test(s)), '仍有页面 page-meta 未声明根背景色 / 页面样式');
  ok(!out.some(([, s]) => /page-style="\{\{themeStyle\}\}"/.test(s)), '仍有页面沿用旧 page-style={{themeStyle}}');
});

t('G23 切页防白闪·真根治（v1.5.136）：单页面三栏 —— dock 不再 wx.switchTab，三视图同 WebView 内显隐切换', () => {
  const tabHostSrc = read('utils/tab-host.js');
  const tabCompSrc = read('utils/tab-component.js');
  const cartShellJs = read('pages/cart/cart.js');
  const mineShellJs = read('pages/mine/mine.js');
  const cartShellWxml = read('pages/cart/cart.wxml');
  const mineShellWxml = read('pages/mine/mine.wxml');
  const idxJson = JSON.parse(read('pages/index/index.json'));
  const mineShellOk = (js, w, key) => new RegExp("tabHost\\.setPending\\('" + key + "'\\)").test(js)
    && /wx\.switchTab\(\{\s*url:\s*tabHost\.HOST_URL/.test(js)
    && /themePageStyle/.test(w) && /themeRootBg/.test(w);
  // ① 首页模板挂载两个内部视图组件，三者都在同一个 .container 内的 .tab-pane 中，由 activeTab 控制显隐
  const panesOk = (w) => /class="tab-pane" style="display:\{\{activeTab === 'index' \? 'flex' : 'none'\}\}"/.test(w)
    && /wx:if="\{\{mountedCart\}\}" class="tab-pane" style="display:\{\{activeTab === 'cart' \? 'flex' : 'none'\}\}"/.test(w)
    && /wx:if="\{\{mountedMine\}\}" class="tab-pane" style="display:\{\{activeTab === 'mine' \? 'flex' : 'none'\}\}"/.test(w)
    && /<tab-cart id="tabCart"/.test(w) && /<tab-mine id="tabMine"/.test(w);
  ok(panesOk(idxWxml), '首页不是单页面三栏：缺内部 .tab-pane 显隐容器或 tab-cart/tab-mine 组件挂载');
  ok(idxJson.usingComponents && idxJson.usingComponents['tab-cart'] && idxJson.usingComponents['tab-mine'], 'index.json 未注册 tab-cart / tab-mine 组件');
  ok(!panesOk(idxWxml.replace('wx:if="{{mountedCart}}"', 'wx:if="{{false}}"')), '判据失效：缺购物车视图挂载竟然通过');

  // ② 首页逻辑：内部切栏入口 switchTabTo / _switchTabCore，三栏生命周期分流，产品栏离页原逻辑保留
  const idxLogicOk = (js) => /activeTab:\s*'index'/.test(js)
    && /mountedCart:\s*false/.test(js) && /mountedMine:\s*false/.test(js)
    && /switchTabTo\s*\(\s*target\s*\)\s*\{/.test(js)
    && /_switchTabCore\s*\(\s*key\s*,\s*curKey\s*\)\s*\{/.test(js)
    && /_tabComp\s*\(\s*key\s*\)\s*\{/.test(js)
    && /_showTab\s*\(\s*key\s*\)\s*\{/.test(js)
    && /_leaveIndex\s*\(\s*\)\s*\{/.test(js)
    && /panel\._tabShow\(\)|_tabShow\s*\(\s*\)/.test(js)
    && /c\._tabShow\(\)/.test(js) && /c2\._tabShow\(\)/.test(js)
    && /_tabHide\(\)/.test(js)
    && /wx\.setNavigationBarTitle\(\{\s*title:\s*tabHost\.titleOf\(key\)/.test(js)
    && /tabHost\.takePending\(\)/.test(js)
    && /options\.tab/.test(js) && /tabHost\.setPending\(key\)/.test(js);
  ok(idxLogicOk(idxJs), '首页单页面切栏逻辑不完整（switchTabTo / 组件 _tabShow / 切回 _leaveIndex / 标题 / pending）');
  ok(!idxLogicOk(idxJs.replace('switchTabTo(target) {', 'switchTabToX(target) {')), '判据失效：缺 switchTabTo 竟然通过');
  ok(!idxLogicOk(idxJs.replace(/c\._tabShow\(\)/g, 'x()').replace(/c2\._tabShow\(\)/g, 'x()')), '判据失效：组件不调 _tabShow 竟然通过');

  // ③ dock 点击真实调用路径：onTabTap 只走宿主内部切栏；不得再出现真正的 wx.switchTab(...) 调用
  const tapStart = tabJs.indexOf('onTabTap(e) {');
  const tapBlock = tapStart >= 0 ? tabJs.slice(tapStart, tabJs.indexOf('  }\n});', tapStart)) : '';
  ok(/tabHost\.hostPage\(\)/.test(tapBlock) && /host\.switchTabTo\(item\.pagePath\)/.test(tapBlock), 'dock onTabTap 未走宿主内部切栏 switchTabTo');
  ok(!/wx\.switchTab\s*\(/.test(tapBlock), 'dock onTabTap 仍在调用 wx.switchTab（会重建页面闪白）');
  ok(!/wx\.switchTab\s*\(/.test(tabJs), 'custom-tab-bar 仍存在 wx.switchTab 调用（代码，不含注释）');

  // ④ 历史页面跳转全部走 goTab（已在宿主内直接切栏；在其他页则写 pending 回宿主），无残留 wx.switchTab 调用
  const goTabPages = [
    'pages/order/success.js', 'pages/order/detail.js', 'pages/auth/apply.js',
    'pages/quote/preview.js', 'pages/quote/list.js', 'pages/admin/customers.js'
  ];
  const cleanSwitch = (src) => !/wx\.switchTab\s*\(/.test(src.replace(/\/\/[^\n]*/g, '')) && /tabHost\.goTab\(/.test(src);
  ok(goTabPages.every((f) => cleanSwitch(read(f))), '仍有页面直接用 wx.switchTab 跳三栏（应统一 tabHost.goTab）');
  ok(cleanSwitch(cartJs), '购物车组件 goBrowse 未走 tabHost.goTab("index")');

  // ⑤ 组件适配层：Page 配置适配成 Component（原方法全进 methods，getTabBar 转发宿主，apply-shared 共享全局玻璃样式）
  ok(/function makeTabComponent\s*\(/.test(tabCompSrc)
    && /methods\.getTabBar = function/.test(tabCompSrc)
    && /getTabBar\(\)/.test(tabCompSrc)
    && /styleIsolation:\s*'apply-shared'/.test(tabCompSrc)
    && /methods\._tabShow = function/.test(tabCompSrc)
    && /methods\._tabHide = function/.test(tabCompSrc)
    && /lifetimes:\s*\{[\s\S]{0,160}attached\(\)/.test(tabCompSrc), 'tab-component 适配层不完整');
  ok(/Component\(tabComponent\.makeTabComponent\(__pageCfg\)\)/.test(cartJs) && /Component\(tabComponent\.makeTabComponent\(__pageCfg\)\)/.test(mineJs), '购物车/我的组件未通过适配层注册为 Component');
  ok(/<scroll-view scroll-y class="tab-scroll">/.test(mineWxml) && /\.tab-scroll\s*\{[^}]*height:\s*100%/.test(mineWxss), '我的视图缺少内部滚动容器（单页面内无法整页滚动）');
  ok(/\.container\s*\{[^}]*height:\s*100%/.test(cartWxss) && !/\.container\s*\{[^}]*height:\s*100vh/.test(cartWxss), '购物车视图 .container 仍写死 100vh');

  // ⑥ 旧入口壳：页面 path 仍保留（tabBar.list 合规），只写 pending 再切回唯一宿主页，且整屏主题底色不露白
  ok(mineShellOk(cartShellJs, cartShellWxml, 'cart'), '购物车旧入口壳不完整');
  ok(mineShellOk(mineShellJs, mineShellWxml, 'mine'), '我的旧入口壳不完整');
  ok(/position:\s*fixed[\s\S]{0,80}background-color:\s*var\(--page-bg-solid/.test(read('pages/cart/cart.wxss')), '购物车壳页缺整屏主题底色');
  ok(/position:\s*fixed[\s\S]{0,80}background-color:\s*var\(--page-bg-solid/.test(read('pages/mine/mine.wxss')), '我的壳页缺整屏主题底色');

  // ⑦ tab-host 关键协议
  ok(/const HOST_ROUTE = 'pages\/index\/index'/.test(tabHostSrc)
    && /const HOST_URL = '\/pages\/index\/index'/.test(tabHostSrc)
    && /function goTab\s*\(/.test(tabHostSrc)
    && /function hostPage\s*\(/.test(tabHostSrc)
    && /function setPending\s*\(/.test(tabHostSrc)
    && /function takePending\s*\(/.test(tabHostSrc)
    && /hostPage\(\)[\s\S]{0,220}host\.switchTabTo\(key\)/.test(tabHostSrc)
    && /setPending\(key\);[\s\S]{0,160}wx\.switchTab/.test(tabHostSrc), 'tab-host 协议不完整');
});

t('G24 单页面三栏收尾（v1.5.137）：切栏回来品牌一行不塌 / 工程商视角角标排除管理员代客单', () => {
  const idxCss = read('pages/index/index.wxss');
  const pendingCf = readRepo('cloudfunctions/pendingCounts/index.js');
  const getOrdersCf = readRepo('cloudfunctions/getOrders/index.js');
  const todosSrc2 = read('utils/todos.js');

  // ① 横滑 scroll-view 在 display:none 过再显示时会塌成 0 高 → 品牌条显式定高（一行 102rpx）+ 不被压缩
  const stripOk = (css) => /\.brand-strip\s*\{[^}]*height:\s*102rpx/.test(css)
    && /\.brand-strip\s*\{[^}]*flex-shrink:\s*0/.test(css);
  ok(stripOk(idxCss), '品牌条未显式定高：切栏回来 scroll-view 塌成 0 高，整行品牌看不见');
  ok(!stripOk(idxCss.replace(/height:\s*102rpx;?/, '')), '判据失效：品牌条缺固定高度竟然通过');

  // ② 工程商/经销商视角角标：真实管理员切视角时「我的订单」排除管理员代客单（createdByAdmin=true），角标与列表同口径
  const cfOk2 = (src) => /out\.myOrdersSelf\s*=/.test(src)
    && /createdByAdmin:\s*_\.neq\(true\)/.test(src)
    && /myOrdersSelf:\s*0/.test(src);
  ok(cfOk2(pendingCf), 'pendingCounts 未返回 myOrdersSelf（工程商视角我的订单仍会算进管理员代客单）');
  ok(!cfOk2(pendingCf.replace('createdByAdmin: _.neq(true)', '')), '判据失效：pendingCounts 不排除代客单竟然通过');

  const todosOk2 = (src) => /isRealAdmin/.test(src)
    && /dealerView\s*=\s*!adminView\s*&&\s*isRealAdmin\(\)/.test(src)
    && /if \(dealerView\) myOrders = Number\(raw\.myOrdersSelf\) \|\| 0/.test(src);
  ok(todosOk2(todosSrc2), 'todos 未在工程商视角改用 myOrdersSelf（切视角后 65 角标残留）');
  ok(!todosOk2(todosSrc2.replace(/if \(dealerView\) myOrders = Number\(raw\.myOrdersSelf\) \|\| 0;?/, '')), '判据失效：todos 不按视角换算竟然通过');

  const goOk2 = (src) => /if \(realAdmin\) ands\.push\(\{ createdByAdmin: db\.command\.neq\(true\) \}\)/.test(src);
  ok(goOk2(getOrdersCf), 'getOrders 工程商视角未排除管理员代客单（列表与角标对不上）');
  ok(!goOk2(getOrdersCf.replace(/if \(realAdmin\) ands\.push\(\{ createdByAdmin: db\.command\.neq\(true\) \}\);?/, '')), '判据失效：getOrders 不排除代客单竟然通过');
});


t('G25 圣诞装饰与购物车拖拽（v1.5.138）：通知首卡积雪 / 弹窗页不被 overflow 裁掉彩带积雪 / 拖拽缩放 1.05·0.95', () => {
  const appCss2 = read('app.wxss');
  const notifyW = read('pages/admin/notify.wxml');
  const popupW = read('pages/admin/popup/popup.wxml');
  const popupC = read('pages/admin/popup/popup.wxss');
  const cartJs2 = read('components/tab-cart/tab-cart.js');

  // ① 通知设置第一张卡（①企微消息推送）必须有 snow-top
  const notifySnowOk = (w) => /class="card sec snow-top">\s*<text class="sec-title">① 企业微信/.test(w);
  ok(notifySnowOk(notifyW), '通知设置第一张卡缺 snow-top（首卡没有雪堆）');
  ok(!notifySnowOk(notifyW.replace('class="card sec snow-top"', 'class="card sec"')), '判据失效：通知首卡无雪堆竟然通过');

  // ② 首页弹窗页：卡片不得 overflow:hidden（会裁掉 ::before 彩带外沿与 ::after 雪堆顶部 → 雪堆只剩一条线、四周无彩带）
  const popupCardOk = (css) => !/\.card\s*\{[^}]*overflow:\s*hidden/.test(css);
  ok(popupCardOk(popupC), '首页弹窗 .card 仍有 overflow:hidden：彩带被裁在卡内、雪堆被裁成一条线');
  ok(!popupCardOk(popupC.replace('border-radius: var(--radius-card); margin-bottom: 20rpx;', 'border-radius: var(--radius-card); margin-bottom: 20rpx; overflow: hidden;')), '判据失效：.card overflow:hidden 竟然通过');

  // ③ 说明卡 .tip 与弹窗列表项 .item 挂 xmas-ribbon（非 .card 容器也要缠绕彩带），全局支持该工具类
  const ribbonOk = (w) => /class="tip xmas-ribbon"/.test(w) && /class="item xmas-ribbon \{\{item\.enabled/.test(w);
  ok(ribbonOk(popupW), '首页弹窗 .tip / .item 未挂 xmas-ribbon（卡片周围没有彩带）');
  ok(!ribbonOk(popupW.replace('class="tip xmas-ribbon"', 'class="tip"')), '判据失效：tip 无彩带竟然通过');
  const cssRibbonOk = (css) => /\.xmas-ribbon\s*\{[^}]*position:\s*relative/.test(css) && /\.xmas-ribbon::before\s*\{/.test(css);
  ok(cssRibbonOk(appCss2), 'app.wxss 未定义 .xmas-ribbon 彩带（非 .card 卡片无彩带）');
  ok(!cssRibbonOk(appCss2.replace('.xmas-ribbon::before', '.xmas-ribbon-before')), '判据失效：xmas-ribbon::before 缺失竟然通过');

  // ④ 购物车拖动：选中卡放大 1.05、其余相邻卡缩小 0.95
  const dragScaleOk = (js) => /i === index \? 1\.05 : 0\.95/.test(js) && !/i === index \? 1\.1 : 0\.9/.test(js);
  ok(dragScaleOk(cartJs2), '购物车拖拽缩放不是 1.05 / 0.95');
  ok(!dragScaleOk(cartJs2.replace('i === index ? 1.05 : 0.95', 'i === index ? 1.1 : 0.9')), '判据失效：拖拽缩放 1.1/0.9 竟然通过');
});


t('G26 夜间强制加载不再露日间底色图（v1.5.139）：base app.wxss 无浅色默认底 / 根容器兜底透明 / 弹窗与ERP页 page 不再写死浅底', () => {
  const appCss3 = read('app.wxss');
  const baseCss = appCss3.split('@media (prefers-color-scheme: dark)')[0];
  const dayLeak = (css) => /#E9EEF8|#C2D8FF|#DCC8FF|#BFF0E5/.test(css)
    || /--page-bg-solid:\s*#E9EEF8/.test(css)
    || /background-image:\s*var\(--glass-bg-image/.test(css.split('@media (prefers-color-scheme: dark)')[0])
    || /background-color:\s*var\(--color-bg\)/.test(css.split('@media (prefers-color-scheme: dark)')[0]);
  ok(!dayLeak(appCss3), 'app.wxss 仍写死日间底色/晕染底图：强制夜间时新页加载首帧会先画日间底色');
  ok(dayLeak(baseCss + "\n.glass-bg { background-color: var(--page-bg-solid, #E9EEF8); }"), '判据失效：浅色默认底探测函数失效');

  const fallbackOk = (css) => /\.glass-bg\s*\{[^}]*background-color:\s*var\(--page-bg-solid,\s*transparent\)/.test(css)
    && /\.glass-bg\s*\{[^}]*background-image:\s*var\(--glass-bg-image,\s*none\)/.test(css);
  ok(fallbackOk(appCss3), '.glass-bg 仍带浅色兜底（缺变量时露日间浅底）');
  ok(!fallbackOk(appCss3.replace('var(--page-bg-solid, transparent)', 'var(--page-bg-solid, #E9EEF8)')), '判据失效：.glass-bg 浅色兜底竟然通过');

  const roots = [
    ['pages/index/index.wxss', /\.container\s*\{[^}]*background-color:\s*var\(--page-bg-solid,\s*transparent\)/],
    ['components/tab-cart/tab-cart.wxss', /\.container\s*\{[^}]*background-color:\s*var\(--page-bg-solid,\s*transparent\)/],
    ['components/tab-mine/tab-mine.wxss', /\.mine\s*\{[^}]*background-color:\s*var\(--page-bg-solid,\s*transparent\)/],
    ['pages/cart/cart.wxss', /background-color:\s*var\(--page-bg-solid,\s*transparent\)/],
    ['pages/mine/mine.wxss', /background-color:\s*var\(--page-bg-solid,\s*transparent\)/]
  ];
  ok(roots.every(([f, re]) => re.test(read(f))), '三栏根容器/壳页仍用 #E9EEF8 浅色兜底（强制夜间加载会露浅底）');
  ok(!roots.every(([f, re]) => re.test(read(f).replace('var(--page-bg-solid, transparent)', 'var(--page-bg-solid, #E9EEF8)'))), '判据失效：根容器浅色兜底竟然通过');

  ok(!/page\s*\{\s*background:\s*var\(--color-bg-soft\)/.test(read('pages/admin/popup/popup.wxss')), '首页弹窗页 page 仍写死日间浅底（强制夜间加载先闪浅色）');
  ok(!/page\s*\{[^}]*background:\s*var\(--color-bg-soft\)/.test(read('pages/admin/erp.wxss')), 'ERP 页 page 仍写死日间浅底');
});

t('G27 圣诞装饰内沿完整显示 + 商品管理夜间白块暗化（v1.5.140）：彩带贴卡内沿不依赖外扩 / 雪堆收进卡顶不被裁成直线 / 可见性操作条跟随主题变量', () => {
  const appCss4 = read('app.wxss');
  const prodCss = read('pages/admin/products/products.wxss');

  // ① 彩带 ::before 必须内收（四边 0）+ 抬到卡片背景之上，scroll-view 不再裁掉左右两侧
  const ribbonInsetOk = (css) => {
    const m = css.match(/\.card::before,\s*\n\.brand-row::before,\s*\n\.xmas-ribbon::before\s*\{[^}]*\}/);
    if (!m) return false;
    return /left:\s*0;/.test(m[0]) && /right:\s*0;/.test(m[0]) && /top:\s*0;/.test(m[0]) && /bottom:\s*0;/.test(m[0])
      && !/calc\(-1 \* var\(--xmas-edge/.test(m[0])
      && /z-index:\s*[1-9]/.test(m[0]);
  };
  ok(ribbonInsetOk(appCss4), '彩带伪元素仍向卡外扩/压在卡片背景之下：列表页左右两侧彩带会被滚动容器裁掉');
  ok(!ribbonInsetOk(appCss4.replace(/(\.card::before,[\s\S]*?)left: 0;/, '$1left: calc(-1 * var(--xmas-edge, 6rpx));')), '判据失效：彩带外扩竟然通过');
  ok(!ribbonInsetOk(appCss4.replace(/z-index:\s*2;\s*\n  pointer-events: none;\s*\n\}\n\/\* 积雪/, 'z-index: -1;\n  pointer-events: none;\n}\n/* 积雪')), '判据失效：彩带 z-index:-1 竟然通过');

  // ② 雪堆 ::after 容器（v1.5.150 / v1.5.152）：内联 SVG 恢复旧版波浪雪堆（上沿圆润雪丘 + 底部 5 条细长尖头雪泪），
  //    v1.5.152 起容器左右不再内收（与卡片彩带同宽），两端小雪泪落在卡片左右角上；
  //    容器 left/right 0、top -27rpx、height 90rpx，不用翻转/渐变
  const snowInsetOk = (css) => {
    const m = css.match(/\.card\.snow-top::after,\s*\n\.brand-row\.snow-top::after\s*\{[^}]*\}/);
    if (!m) return false;
    const body = m[0].replace(/\/\*[\s\S]*?\*\//g, '');
    return /left:\s*0;\s*right:\s*0;\s*top:\s*-27rpx;\s*height:\s*90rpx;/.test(body)
      && /background:\s*var\(--snow-cap, none\);/.test(body)
      && /background-size:\s*100% 100%;/.test(body)
      && !/transform:/.test(body)
      && !/radial-gradient/.test(body);
  };
  ok(snowInsetOk(appCss4), '雪堆容器不符（应 left/right 0 与彩带同宽、top -27rpx、height 90rpx、var(--snow-cap) 铺满、无 transform/渐变）');
  ok(!snowInsetOk(appCss4.replace('left: 0;\n  right: 0;\n  top: -27rpx;', 'left: 10rpx;\n  right: 10rpx;\n  top: -27rpx;')), '判据失效：雪堆左右内收 10rpx 竟然通过（两端雪泪会被拉回内侧）');
  ok(!snowInsetOk(appCss4.replace('top: -27rpx;\n  height: 90rpx;', 'top: -60rpx;\n  height: 120rpx;')), '判据失效：雪堆伸出过深竟然通过');
  ok(!snowInsetOk(appCss4.replace('background: var(--snow-cap, none);', 'background: none;')), '判据失效：雪堆无背景图竟然通过');
  ok(!snowInsetOk(appCss4.replace('z-index: 3;\n  pointer-events: none;\n}', 'z-index: 3;\n  transform: scaleY(-1);\n  pointer-events: none;\n}')), '判据失效：雪堆又加翻转竟然通过');

  // ③ 商品管理页夜间白块：可见性操作条 / 文本域 / 勾选框全部走主题变量，不再写死浅色
  const vbDarkOk = (css) => /\.vb-item\s*\{[^}]*background:\s*var\(--color-bg-soft\)/.test(css)
    && /\.vb-t\s*\{[^}]*color:\s*var\(--t2/.test(css)
    && /\.vb-s\s*\{[^}]*color:\s*var\(--t3/.test(css)
    && !/#F7F8FA/i.test(css);
  ok(vbDarkOk(prodCss), '商品管理页可见性操作条仍写死浅色底/字色：夜间模式出现白色方块');
  ok(!vbDarkOk(prodCss.replace('background: var(--color-bg-soft);', 'background: #F7F8FA;')), '判据失效：vb-item 写死白底竟然通过');
  const fieldDarkOk = (css) => /\.field-ta\s*\{[^}]*background:\s*var\(--color-input-bg\)/.test(css)
    && /\.checkbox\s*\{[^}]*border:\s*2rpx solid var\(--color-border\)/.test(css);
  ok(fieldDarkOk(prodCss), '商品管理页输入域/勾选框仍写死浅色边底（夜间发白）');
  ok(!fieldDarkOk(prodCss.replace('background: var(--color-input-bg);', 'background: #F7F8FA;')), '判据失效：field-ta 写死白底竟然通过');
});


t('G28 商品管理左右分栏独立滚动（v1.5.141）：page 锁视口高禁整页滚动 / 右侧列表内置下拉刷新 / 刷新方法存在', () => {
  const prodCss2 = read('pages/admin/products/products.wxss');
  const prodWxml2 = read('pages/admin/products/products.wxml');
  const prodJson2 = read('pages/admin/products/products.json');
  const prodJs2 = read('pages/admin/products/products.js');

  // ① page 必须锁成视口高并禁止整页滚动，否则 .page height:100% 被内容撑开 → 两栏 scroll-view 都失效、整页一起滚
  const pageLockOk = (css) => /(?:^|\n)page\s*\{[^}]*height:\s*100%[^}]*overflow:\s*hidden/.test(css);
  ok(pageLockOk(prodCss2), '商品管理页未锁定 page 高度/禁止整页滚动：左右两栏会跟随整页同步滑动');
  ok(!pageLockOk(prodCss2.replace('page { height: 100%; overflow: hidden; }', '')), '判据失效：缺少 page 锁定竟然通过');
  ok(/"disableScroll"\s*:\s*true/.test(prodJson2) && !/"enablePullDownRefresh"\s*:\s*true/.test(prodJson2), '商品管理页仍开启整页下拉刷新/未禁整页滚动：会与左右分栏滚动打架');

  // ② 右侧商品列表：自身滚动 + 内置下拉刷新（替代整页下拉刷新）
  const listOk = (w) => /<scroll-view class="list[^"]*"[^>]*scroll-y="true"[^>]*refresher-enabled="\{\{true\}\}"[^>]*refresher-triggered="\{\{refreshing\}\}"[^>]*bindrefresherrefresh="onListRefresh"/.test(w);
  ok(listOk(prodWxml2), '右侧商品列表未接内置下拉刷新：锁定页面高度后无法下拉刷新');
  ok(!listOk(prodWxml2.replace('refresher-enabled="{{true}}"', '')), '判据失效：列表无 refresher-enabled 竟然通过');
  ok(/<scroll-view class="cats"\s+scroll-y="true">/.test(prodWxml2), '左侧类别 scroll-view 不再独立纵向滚动');

  // ③ JS：refreshing 状态 + onListRefresh 落地并复位
  const refreshOk = (js) => /refreshing:\s*false/.test(js)
    && /onListRefresh\(\)\s*\{[\s\S]*?this\.setData\(\{\s*refreshing:\s*true\s*\}\)[\s\S]*?this\.load\(\)\.then\(\(\)\s*=>\s*this\.setData\(\{\s*refreshing:\s*false\s*\}\)\)/.test(js);
  ok(refreshOk(prodJs2), '商品管理页缺少 onListRefresh / refreshing 复位逻辑');
  ok(!refreshOk(prodJs2.replace('refreshing: false }))', 'loading: false }))')), '判据失效：onListRefresh 不复位竟然通过');
});


t('G29 圣诞雪堆内联 SVG 仅圣诞注入 --snow-cap + 夜间下拉刷新不再白底（v1.5.150）：非圣诞不显示雪 / 刷新底与转圈跟随主题', () => {
  const themeSrc2 = read('utils/theme.js');
  const prodWxml3 = read('pages/admin/products/products.wxml');

  // ① 圣诞雪堆（v1.5.150）：theme.js 内联 SVG 仅圣诞主题注入 --snow-cap
  ok(/const SNOW_SVG_B64 = '[A-Za-z0-9+/=]+';/.test(themeSrc2), 'theme.js 缺少 SNOW_SVG_B64');
  ok(/const XMAS_SNOW_CAP = '--snow-cap: url\("data:image\/svg\+xml;base64,' \+ SNOW_SVG_B64 \+ '"\)';/.test(themeSrc2), 'theme.js 缺少 XMAS_SNOW_CAP 注入串');
  // v1.8.84：pageStyle 改为读到 theme 再分支（圣诞 / 2027 新年各注入自己的 --snow-cap）—— 断言改为看分支本身
  const nySnowOk = (src) => /const _th = getTheme\(\);/.test(src) && /if \(_th === 'christmas'\) parts\.push\(XMAS_RING, XMAS_SNOW_CAP\);/.test(src) && /if \(_th === 'newyear'\) parts\.push\(NEWYEAR_RING, NEWYEAR_CAP/.test(src);
  ok(nySnowOk(themeSrc2), '--snow-cap 未限定仅在圣诞 / 2027 新年主题注入');
  ok(!/--snow-fill|scaleY\(-1\)/.test(themeSrc2), 'theme.js 残留 v1.5.147 渐变/翻转雪堆旧方案');
  ok(!nySnowOk(themeSrc2.replace('parts.push(XMAS_RING, XMAS_SNOW_CAP);', 'parts.push(XMAS_RING);')), '判据失效：圣诞主题不注入 --snow-cap 竟然通过');

  // ② 下拉刷新底色/转圈不再写死 transparent 或落回原生默认白底，绑定主题数据
  const refreshBindOk = (w) => /refresher-background="\{\{themeRefresherBg\}\}"/.test(w)
    && /refresher-default-style="\{\{themeRefresherStyle\}\}"/.test(w);
  ok(refreshBindOk(prodWxml3), '商品列表下拉刷新仍写死背景/未跟随主题：夜间刷新会露白底');
  ok(!refreshBindOk(prodWxml3.replace('refresher-background="{{themeRefresherBg}}"', 'refresher-background="transparent"')), '判据失效：transparent 刷新底竟然通过');

  const themeDataOk = (js) => /themeRefresherBg:\s*c\.winBg/.test(js)
    && /themeRefresherStyle:\s*isDark\(\)\s*\?\s*'white'\s*:\s*'black'/.test(js);
  ok(themeDataOk(themeSrc2), 'themeData 未提供随主题变化的下拉刷新底色/转圈样式');
  ok(!themeDataOk(themeSrc2.replace('themeRefresherBg: c.winBg', 'themeRefresherBg: "#FFFFFF"')), '判据失效：刷新底写死白色竟然通过');
});


t('G30 商品管理顶部工具只受手动折叠面板控制（v1.5.162）/ 面板必须抬到玻璃底之上（v1.5.163）：移除旧 toolsHidden 滚动自动收起，且 maint-head/maint-body 要有 z-index:1（否则点得到但看不见、展开也空白）', () => {
  const prodWxml4 = read('pages/admin/products/products.wxml');
  const prodCss3 = read('pages/admin/products/products.wxss');
  const prodJs3 = read('pages/admin/products/products.js');

  // ① 四个块都不再挂 tools-off 折叠类（否则展开的面板会被滚动隐藏成空白）；列表不再监听 onListScroll
  const noToolsOff = (w) => !/tools-off/.test(w)
    && /class="stock-bar"/.test(w)
    && /class="actions"/.test(w)
    && /class="sync-log"/.test(w)
    && /class="vis-bar"/.test(w)
    && !/bindscroll="onListScroll"/.test(w)
    && /class="maint-body"/.test(w)
    && /wx:if="\{\{maintExpanded\}\}"/.test(w);
  ok(noToolsOff(prodWxml4), '面板内容仍挂 tools-off 或列表仍监听 onListScroll：滑动会把展开的面板隐藏成空白');
  ok(!noToolsOff(prodWxml4.replace('class="actions"', 'class="actions tools-off"')), '判据失效：大按钮重新挂上 tools-off 竟然通过');
  ok(!noToolsOff(prodWxml4.replace('bindscrolltolower="onReachBottom"', 'bindscroll="onListScroll" bindscrolltolower="onReachBottom"')), '判据失效：列表重新监听滚动竟然通过');

  // ② 样式：不再有 tools-off 的 display:none 规则
  ok(!/\.tools-off/.test(prodCss3), 'tools-off 隐藏样式残留：面板内容仍可能被滚动藏掉');

  // ②b v1.5.163：面板头和展开体必须和其它固定块一样 position:relative; z-index:1。
  //     .glass-bg 是 pointer-events:none 的 fixed 层（z-index:0）：不抬层就会「点得到、看不见」。
  const maintLayerOk = (css) => /\.page\s*>\s*\.maint-head\s*,\s*\.page\s*>\s*\.maint-body\s*\{[^}]*position:\s*relative[^}]*z-index:\s*1/.test(css);
  ok(maintLayerOk(prodCss3), '商品维护面板头/体没有压在玻璃底之上（z-index:1）：入口和展开内容会显示空白');
  ok(!maintLayerOk(prodCss3.replace('.page > .maint-head, .page > .maint-body { position: relative; z-index: 1; }', '.page > .maint-head, .page > .maint-body { position: relative; }')), '判据失效：面板又沉回玻璃底之下竟然通过');

  // ③ JS：不再有 toolsHidden / onListScroll / 滚动方向累计状态；toggleMaint 只切 maintExpanded
  const cleanJs = (js) => !/toolsHidden/.test(js)
    && !/onListScroll\s*\(/.test(js)
    && !/_downRun|_upRun|_listTop/.test(js)
    && /toggleMaint\(\)\s*\{\s*this\.setData\(\{\s*maintExpanded:\s*!this\.data\.maintExpanded\s*\}\);\s*\}/.test(js);
  ok(cleanJs(prodJs3), 'JS 仍残留 toolsHidden/onListScroll 自动收起逻辑，或 toggleMaint 未只切 maintExpanded');
  ok(!cleanJs(prodJs3.replace('this.setData({ maintExpanded: !this.data.maintExpanded });', 'this.setData({ maintExpanded: !this.data.maintExpanded, toolsHidden: false });')), '判据失效：toggleMaint 重新写 toolsHidden 竟然通过');
});

t('G31 雪堆恢复旧版好看波浪 + 细长尖头雪泪 + 两端下垂小雪泪再向两侧收（v1.5.152）：上沿圆润起伏雪丘（不规则波浪）、底部 5 条窄长尖头雪泪（不是椭圆）、左右两端各 1 条小雪泪贴住两端（左 cx≤5 / 右 cx≥396，v1.5.152 由 7.5 / 394.5 外移）、平底 y=44 映射卡内 6rpx 与彩带齐平、主雪泪垂入卡内 30~51rpx', () => {
  const themeSrc3 = read('utils/theme.js');
  const appCss5 = read('app.wxss');
  const prodCss5 = read('pages/admin/products/products.wxss');
  const mB = themeSrc3.match(/const SNOW_SVG_B64 = '([^']+)'/);
  ok(!!mB, 'theme.js 缺少 SNOW_SVG_B64');
  const svg = mB ? Buffer.from(mB[1], 'base64').toString('utf8') : '';
  const dM = svg.match(/\bd="([^"]+)"/);
  ok(!!dM, '雪堆 SVG 缺少 path');
  const d = dM ? dM[1] : '';
  const cssM = appCss5.match(/\.card\.snow-top::after,\s*\n\.brand-row\.snow-top::after\s*\{[^}]*\}/);
  ok(!!cssM, 'app.wxss 缺少雪堆 ::after 块');
  const cssBody = cssM ? cssM[0].replace(/\/\*[\s\S]*?\*\//g, '') : '';
  const boxM = cssBody.match(/top:\s*(-?\d+)rpx;\s*height:\s*(\d+)rpx;/);
  ok(!!boxM, '雪堆容器缺少 top/height 几何参数');
  const cssTop = boxM ? Number(boxM[1]) : 0;
  const cssH = boxM ? Number(boxM[2]) : 0;

  const parsePath = (path) => {
    const toks = path.match(/[MLCZ]|-?\d+(?:\.\d+)?/g) || [];
    const segs = [];
    let i = 0, cx = 0, cy = 0;
    const num = () => Number(toks[i++]);
    while (i < toks.length) {
      const c = toks[i++];
      if (c === 'M' || c === 'L') {
        const x = num(), y = num();
        segs.push({ cmd: c, x0: cx, y0: cy, x, y });
        cx = x; cy = y;
      } else if (c === 'C') {
        const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
        segs.push({ cmd: 'C', x0: cx, y0: cy, x1, y1, x2, y2, x, y });
        cx = x; cy = y;
      } else if (c === 'Z') {
        segs.push({ cmd: 'Z', x0: cx, y0: cy });
      }
    }
    return segs;
  };
  // 返回解析出的雪堆结构特征，供正常路径和反向注入共用
  const analyze = (path) => {
    const sg = parsePath(path);
    const groups = [];
    let cur = [];
    for (const s of sg) {
      if (s.cmd === 'L') { if (cur.length) { groups.push(cur); cur = []; } }
      else if (s.cmd === 'C') cur.push(s);
    }
    if (cur.length) groups.push(cur);
    const top = groups[0] || [];
    const drips = [];
    const endDrips = [];
    for (let gi = 1; gi < groups.length; gi++) {
      const g = groups[gi];
      const ys = g.flatMap(s => [s.y0, s.y1, s.y2, s.y]);
      const maxY = Math.max(...ys);
      // 阈值 52：端部小雪泪较浅（垂到 y≈57），也要收进来单独识别
      if (maxY <= 52 || g.length < 3) continue;
      // 取垂得最深的一段 C（雪泪尖端），统计它的横向跨度判断是否细长（椭圆雪泪会很宽）
      let tip = g[0];
      let tipY = -1;
      for (const s of g) {
        const sy = Math.max(s.y0, s.y1, s.y2, s.y);
        if (sy > tipY) { tipY = sy; tip = s; }
      }
      const xs = [tip.x0, tip.x1, tip.x2, tip.x];
      const width = Math.max(...xs) - Math.min(...xs);
      const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
      const baseY = g[0].y0;
      const rec = { maxY, width, baseY, length: maxY - baseY, cx };
      // v1.5.151：左右两端（尖端中心在 x<30 / x>370）且较短（<30）的是端部小雪泪；其余算主雪泪
      if (rec.length < 30 && (cx < 30 || cx > 370) && rec.length >= 12) endDrips.push(rec);
      else drips.push(rec);
    }
    const Ls = sg.filter(s => s.cmd === 'L');
    const baseYs = Ls.filter(s => s.x > 0 && s.x < 400 && s.y >= 30 && s.y <= 50).map(s => s.y);
    const topYs = top.flatMap(s => [s.y0, s.y1, s.y2, s.y]);
    const topXs = top.map(s => s.x);
    const gaps = new Set();
    for (let k = 1; k < topXs.length; k++) gaps.add(Math.round(topXs[k] - topXs[k - 1]));
    return { sg, top, drips, endDrips, baseYs, topYs, gaps };
  };
  const pathOk = (path) => {
    if (!/^M0 30\s/.test(path.replace(/\s+/g, ' ')) && !/^M0 30\n/.test(path)) return false;
    // v1.5.151：左端收口沿雪泪弧线回到顶部起点（L0 30 Z），不再是 L0 44 的垂直平切
    if (!/L\s?0 30 Z$/.test(path)) return false;
    const a = analyze(path);
    // ① 上沿波浪：≥4 段 C 组成，波峰波谷起伏明显且高低/横向间距不规则
    if (a.top.length < 4) return false;
    if (Math.min(...a.topYs) > 8 || Math.max(...a.topYs) < 36) return false; // 起伏幅度 ≥20
    const crests = a.top.slice(0, -1).map(s => Math.min(s.y1, s.y2, s.y));
    if (new Set(crests.map(v => Math.round(v / 4))).size < 2) return false; // 波峰高低不一
    if (a.gaps.size < 3) return false;                                     // 横向间距不规则
    // ② 底边平直分段（y 34~44 阶梯状收边，最深处 y=44 与彩带下沿齐平）
    if (a.baseYs.length < 5) return false;
    if (Math.max(...a.baseYs) < 42 || Math.min(...a.baseYs) > 35) return false;
    // ③ 5 条细长雪泪：窄（尖端横向跨度 ≤12 单位，不是椭圆）、够长（≥30 单位）、从底边接出、长短不一
    if (a.drips.length < 5) return false;
    if (!a.drips.every(x => x.width <= 12)) return false;
    if (!a.drips.every(x => x.length >= 30)) return false;
    if (!a.drips.every(x => x.baseY >= 33 && x.baseY <= 45)) return false;
    if (new Set(a.drips.map(x => x.maxY)).size < 4) return false;
    // ④ v1.5.152：左右两端各有一条下垂小雪泪，且必须贴住雪层两端（左 cx≤5 / 右 cx≥396），
    //    端部既不再垂直平切（防垂直隔断），也不再缩在内侧
    if (!a.endDrips.some(x => x.cx <= 5 && x.width <= 12)) return false;
    if (!a.endDrips.some(x => x.cx >= 396 && x.width <= 12)) return false;
    return true;
  };
  ok(pathOk(d), '雪堆轮廓不符：需旧版圆润波浪（≥4 峰且高低/间距不规则）+ 底部 5 条细长尖头雪泪（尖宽≤12 单位、长≥30 单位、长短不一）+ 左右两端各 1 条下垂小雪泪');
  ok(pathOk(d), '原路径应通过（自检）');

  // 几何换算（viewBox 120 → cssH/120 rpx 每单位）：y=44 底边 → 卡内 6rpx 与彩带下沿齐平；
  // 雪丘峰顶 y≈4 向上高出卡顶 ≥10rpx；雪泪最深 y=104 垂入卡内 ≥28rpx
  const ribbonM = themeSrc3.match(/--xmas-edge:\s*(\d+)rpx/);
  const ribbonEdge = ribbonM ? Number(ribbonM[1]) : 6;
  const scale = cssH / 120;
  const baselineCard = 44 * scale + cssTop;
  ok(Math.abs(baselineCard - ribbonEdge) < 0.6, '雪堆平底与彩带不齐平（底边在卡内 ' + baselineCard + 'rpx，彩带 ' + ribbonEdge + 'rpx）');
  const peakCard = 4 * scale + cssTop;
  ok(peakCard <= -10, '雪丘没有向上高出卡顶（峰 ' + peakCard + 'rpx）');
  const mainDrips = analyze(d).drips;
  const deepestDrip = Math.max(...mainDrips.map(x => x.maxY)) * scale + cssTop;
  const shortestDrip = Math.min(...mainDrips.map(x => x.maxY)) * scale + cssTop;
  ok(deepestDrip >= 28 && shortestDrip >= 20, '雪泪没有垂进卡内（最深 ' + deepestDrip + 'rpx / 最短 ' + shortestDrip + 'rpx）');
  // 端部小雪泪也必须垂到卡内（y≈57 → 约 15.7rpx），否则只是平切缺口的假雪泪
  const endMinDrop = Math.min(...analyze(d).endDrips.map(x => x.maxY)) * scale + cssTop;
  ok(endMinDrop >= 12, '两端小雪泪不够长，没垂进卡内（最短 ' + endMinDrop + 'rpx）');

  // 反向注入
  const flatTop = d.replace(/M0 30[\s\S]*?L\s?400 34/, 'M0 30 L400 30 L400 34');
  ok(!pathOk(flatTop), '判据失效：抹平上沿波浪竟然通过');
  const regularWave = d.replace(/M0 30[\s\S]*?L\s?400 34/,
    'M0 22 C 80 6, 40 38, 80 22 C 160 6, 120 38, 160 22 C 240 6, 200 38, 240 22 C 320 6, 280 38, 320 22 C 360 6, 340 38, 400 24 L400 34');
  ok(!pathOk(regularWave), '判据失效：等高等距规律波浪竟然通过');
  const noDrip = d.replace(/L\s?400 34[\s\S]*L\s?0 30 Z/, 'L400 44 L0 44 L0 30 Z');
  ok(!pathOk(noDrip), '判据失效：去掉雪泪竟然通过');
  // v1.5.151：端部小雪泪必须左右各一，少任一端都应判失败（否则两端垂直平切隔断回潮）
  const noRightEnd = d.replace(/L399\.4 34[\s\S]*?L388 34/, 'L388 34');
  ok(!pathOk(noRightEnd), '判据失效：去掉右端小雪泪竟然通过');
  const noLeftEnd = d.replace(/L9 44[\s\S]*?L0 30 Z/, 'L0 44 L0 30 Z');
  ok(!pathOk(noLeftEnd), '判据失效：去掉左端小雪泪竟然通过');
  // v1.5.152：两端小雪泪缩回内侧（旧位置 cx≈7.5 / cx≈394.5）必须判失败
  const inLeftEnd = d.replace(/L9 44[\s\S]*?L0 30 Z/, 'L16 44 C 14 44 13 49 12 58 C 11 68 5 68 4 58 C 3 49 1 44 0 44 L0 30 Z');
  ok(!pathOk(inLeftEnd), '判据失效：左端小雪泪缩回内侧竟然通过');
  const inRightEnd = d.replace(/L399\.4 34[\s\S]*?L388 34/, 'L399 34 C 398 34 397.5 38 397 47 C 396.5 57 393 57 392.5 47 C 392 38 391 34 389 34 L388 34');
  ok(!pathOk(inRightEnd), '判据失效：右端小雪泪缩回内侧竟然通过');
  const cutEnds = d.replace(/L400 34[\s\S]*?L\s?0 30 Z/, 'L400 44 L0 44 Z');
  ok(!pathOk(cutEnds), '判据失效：两端直角平切（垂直隔断）竟然通过');
  const ovalDrip = d.replace('C 384 92 376 92 375 78', 'C 393 92 367 92 366 78');
  ok(!pathOk(ovalDrip), '判据失效：椭圆宽雪泪竟然通过');
  const equalDrip = d
    .replace('C 384 92 376 92 375 78', 'C 384 80 376 80 375 64')
    .replace('C 350 76 343 76 342 64', 'C 350 80 343 80 342 64')
    .replace('C 292 84 284 84 283 70', 'C 292 80 284 80 283 64')
    .replace('C 110 104 101 104 100 88', 'C 110 80 101 80 100 64')
    .replace('C 51 86 43 86 42 72', 'C 51 80 43 80 42 64');
  ok(!pathOk(equalDrip), '判据失效：雪泪等长竟然通过');
  ok(!pathOk(d.replace('C 55 42 53 50 52 72 C 51 86 43 86 42 72', 'C 55 42 53 48 52 58 C 51 66 43 66 42 58')), '判据失效：雪泪太短竟然通过');
  const lowBaseCss = appCss5.replace('top: -27rpx;\n  height: 90rpx;', 'top: -40rpx;\n  height: 90rpx;');
  const lowBox = lowBaseCss.match(/top:\s*(-?\d+)rpx;\s*height:\s*(\d+)rpx;/);
  const lowBaseCard = 44 * (Number(lowBox[2]) / 120) + Number(lowBox[1]);
  ok(Math.abs(lowBaseCard - ribbonEdge) > 2, '判据失效：底边不齐彩带竟然通过');

  // 商品列表首卡：留足顶部空位（≥30rpx）露出上伸雪丘（峰顶高出卡顶约 24rpx）
  const firstCardRoomOk = (css) => /\.list\s+\.card\.snow-top\s*\{\s*margin-top:\s*(3[0-9]|4[0-9])rpx;\s*\}/.test(css);
  ok(firstCardRoomOk(prodCss5), '商品列表首卡未留顶部空位：scroll-view 会裁掉向上伸出的雪丘');
  ok(!firstCardRoomOk(prodCss5.replace('margin-top: 36rpx;', 'margin-top: 0rpx;')), '判据失效：首卡无顶部留白竟然通过');

  // 确认订单首卡同样贴页面顶边：给 .addr 留 ≥28rpx 顶部空位露出向上雪丘
  const confirmCss = read('pages/order/confirm.wxss');
  const addrRoomOk = (css) => /\.addr\s*\{[^}]*margin-top:\s*(2[89]|[3-9]\d)rpx;/.test(css);
  ok(addrRoomOk(confirmCss), '确认订单首卡未留顶部空位：页面顶边会裁掉向上雪丘');
  ok(!addrRoomOk(confirmCss.replace('margin-top: 32rpx;', 'margin-top: 0rpx;')), '判据失效：确认订单首卡无顶部留白竟然通过');
});

t('G32 客户管理卡片不再整卡缩放（v1.5.149）：点「代客开单」/卡片内任意按钮时只有按钮自身缩小，卡片保持原尺寸', () => {
  const custW = read('pages/admin/customers.wxml');
  const custCss = read('pages/admin/customers.wxss');
  const appCss2 = read('app.wxss');
  // ① 两张客户卡（公司聚合卡 / 手动新增档案卡）根节点不得挂 card-tap / card-tap-pressed；
  //    卡片内操作按钮用原生 button 的 button-hover 缩放（app.wxss 全局 0.97），不会带动父卡片
  const cardRootOk = (w) => /<view wx:for="\{\{companyGroups\}\}"[^>]*class="c card">/.test(w)
    && /<view wx:for="\{\{archiveFiltered\}\}"[^>]*class="c card">/.test(w)
    && !/class="c card[^"]*card-tap/.test(w)
    && !/class="c card"[^>]*hover-class="card-tap-pressed"/.test(w)
    && /hover-class="card-tap-pressed"/.test(w) === false;
  ok(cardRootOk(custW), '客户管理卡片仍整卡缩放：公司卡/档案卡根节点须去掉 card-tap 与 hover-class="card-tap-pressed"');
  ok(!cardRootOk(custW.replace('<view wx:for="{{companyGroups}}" wx:for-index="gi" wx:key="key" class="c card">',
    '<view wx:for="{{companyGroups}}" wx:for-index="gi" wx:key="key" class="c card card-tap" hover-class="card-tap-pressed">')), '判据失效：公司卡挂回整卡缩放竟然通过');
  ok(!cardRootOk(custW.replace('<view wx:for="{{archiveFiltered}}" wx:for-index="idx" wx:key="_id" class="c card">',
    '<view wx:for="{{archiveFiltered}}" wx:for-index="idx" wx:key="_id" class="c card card-tap" hover-class="card-tap-pressed">')), '判据失效：档案卡挂回整卡缩放竟然通过');
  // ② 卡片内所有操作按钮仍是 button.mini（自带按下态），全局 button.button-hover 只缩按钮本身到 0.97
  const miniBtns = custW.match(/<button class="mini[^"]*"/g) || [];
  ok(miniBtns.length >= 12, '客户卡片内操作按钮缺失：代客开单等应仍为 button.mini');
  ok(/button\.button-hover\s*\{\s*transform:\s*scale\(var\(--press-scale\)\)/.test(appCss2), '按钮按下缩放规则缺失：button.button-hover 应缩 0.97');
  ok(!/\.card-tap-pressed\s*\{[^}]*scale\(0\.95\)/.test(custCss), '客户页样式仍残留卡级缩放');
  ok(/\.c\s*\{\s*padding: 16rpx 20rpx;\s*margin-bottom: 16rpx;\s*\}/.test(custCss), '客户卡基础样式被意外改动');
});

t('G33 商品详情彩带/雪堆只挂在图片卡片（v1.6.28）：主图卡 .gallery-card.snow-top 有彩带+雪堆，型号参数卡不再挂 snow-top 也不再当首卡承载雪堆', () => {
  const stripC = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '');
  const w = stripC(detailWxml);
  const css = stripC(detailWxss);
  // ① 图片卡片挂 snow-top，且 .gallery 在其内部；型号参数卡/详细参数卡都不挂 snow-top、也不再垫首卡留白
  ok(/<view class="gallery-card snow-top">[\s\S]*?<view class="gallery" ?[^>]*>/.test(w), '商品详情：图片卡片缺少 .gallery-card.snow-top 包裹 .gallery（雪堆/彩带应落在图片卡上）');
  ok(/<view class="info card">/.test(w) && !/snow-top/.test((w.match(/<view class="info card[^"]*">[\s\S]*?<\/view>\s*<!--[\s\S]*?-->/) || [''])[0] || ''), '商品详情：型号参数卡仍挂 snow-top（雪堆应在图片卡片，不在型号参数卡）');
  ok(!/<view class="info card[^"]*snow-top/.test(w) && !/<view class="params card[^"]*snow-top/.test(w), '商品详情：型号参数/详细参数卡不应挂 snow-top（雪堆只在图片卡片）');
  ok(/<view class="params card">/.test(w), '商品详情：详细参数卡结构被改动');
  // ② 彩带 ::before 挂在 .gallery-card 上，四条边各取一次 --card-ring
  const galRibbon = (src) => {
    const m = src.match(/\.gallery-card::before\s*\{[^}]*\}/);
    if (!m) return false;
    return (m[0].match(/var\(--card-ring, none\)/g) || []).length === 4
      && /background-size:\s*100% var\(--xmas-edge/.test(m[0]) && /z-index:\s*[1-9]/.test(m[0]);
  };
  ok(galRibbon(css), '商品详情：图片卡片 .gallery-card::before 未缠绕彩带（图片周围没有彩带）');
  ok(!galRibbon(css.replace('.gallery-card::before', '.gallery-card-before')), '判据失效：图片卡片无彩带竟然通过');
  // ③ 雪堆 ::after 挂在 .gallery-card.snow-top 上，几何与全局首卡一致（top -27rpx / height 90rpx / --snow-cap）
  const galSnow = (src) => {
    const m = src.match(/\.gallery-card\.snow-top::after\s*\{[^}]*\}/);
    if (!m) return false;
    return /top:\s*-27rpx;\s*height:\s*90rpx;/.test(m[0]) && /background:\s*var\(--snow-cap, none\);/.test(m[0]) && /z-index:\s*3;/.test(m[0]);
  };
  ok(galSnow(css), '商品详情：图片卡片 .gallery-card.snow-top::after 未铺雪堆');
  ok(!galSnow(css.replace('top: -27rpx;', 'top: -10rpx;')), '判据失效：图片卡片雪堆几何不对竟然通过');
  // ④ .gallery 自身 overflow:hidden 会裁掉高出卡顶的雪丘 → 装饰挂在 .gallery-card；间距已移到 .gallery-card，.gallery 不再留 margin-bottom
  ok(!/\.gallery\s*\{[^}]*margin-bottom:\s*20rpx/.test(css), '.gallery 仍有 margin-bottom 20rpx（间距已移到 .gallery-card，双重留白）');
  ok(/\.gallery-card\s*\{[^}]*margin-top:\s*32rpx/.test(css), '.gallery-card 缺少顶部留白 margin-top: 32rpx（雪堆高出卡顶会贴住顶部）');
  ok(/\.detail-scroll \.card\s*\{[^}]*var\(--glass-card\)/.test(css), '详情页 .card 玻璃底被改坏');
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
