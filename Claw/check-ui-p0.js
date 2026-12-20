// Claw/check-ui-p0.js —— P0 四项 UI 问题的回归守门（2026-12-17）
//
// 守的是什么（都来自真机截图实证，用户一眼能看出差异）：
//   P0-1 首页状态条副行不再拼冗长尾巴：时间戳在主行、副行只留 cron 短句
//   P0-2 购物车空态有行动按钮「去逛逛」，且空态时隐藏顶部项目名称输入框
//   P0-3 商品图占位块不再印型号文字，改为纯色底 + 居中符号
//   P0-4 订单列表客户名不再用绿色（绿色专属零售价语义）
//
// 为什么写成断言：这些都不是功能 bug，不会报错，只会「看起来别扭」，
// 靠肉眼极易回退。和项目其他守门一样，把判据固化，含反向注入自证防假绿。
//
// 运行：node Claw/check-ui-p0.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');
const read = rel => fs.readFileSync(path.join(MP, rel), 'utf8');

let pass = 0, fail = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
function ok(cond, name, detail) {
  if (!cond) throw new Error(name + (detail ? ' → ' + detail : ''));
}

const idxWxml = read('pages/index/index.wxml');
const idxJs = read('pages/index/index.js');
// v1.5.136：单页面三栏 —— 购物车视图迁入 components/tab-cart（页面仅剩旧入口转发壳）
const cartWxml = read('components/tab-cart/tab-cart.wxml');
const cartJs = read('components/tab-cart/tab-cart.js');
const cardWxml = read('components/product-card/product-card.wxml');
const cardWxss = read('components/product-card/product-card.wxss');
const orderWxss = read('pages/order/list.wxss');

/* ── 判据函数（前向 + 反向注入复用同一套，防判据本身假绿） ── */
// P0-1 首页状态条：
//   v1.5.88 起用户要求去掉「定时同步未运行」提醒，只保留快照时间与刷新按钮
function barFixed(src) {
  return !/点右侧「刷新」立即更新/.test(src)
    && !/stockCronNote/.test(src)
    && !/showCronHelp/.test(src)
    && !/定时同步未运行/.test(src)
    && /库存快照 \{\{stockAtText\}\}/.test(src)
    && /bindtap="refreshStock"/.test(src);
}
function cronShort(src) {
  return !/每小时一次（8:00/.test(src)
    && /后台自动同步 ' \+ stockTimeText\(at\) \+ ' · 每小时'/.test(src);
}
function cartEmptyAction(wxml, js) {
  const hasBtn = /class="empty-go"[^>]*>\s*去逛逛/.test(wxml);
  const w = wxml.match(/<view class="quote-wrap"[^>]*>/);
  const hiddenInput = !!w && /wx:if="\{\{items\.length\}\}"/.test(w[0]);
  // v1.5.136：单页面三栏 —— 回首页改走 tabHost.goTab('index')（宿主页内直接切栏，不再 wx.switchTab）
  const switchTab = /goBrowse\(\)\s*\{[^}]*tabHost\.goTab\('index'\)/.test(js);
  return { hasBtn, hiddenInput, switchTab, all: hasBtn && hiddenInput && switchTab };
}
function placeholderClean(wxml, wxss) {
  // 占位块内容不再是 {{product.model}}，改用独立图标节点并画了简笔符号
  return !/class="pc-placeholder"[^>]*>\{\{product\.model\}\}/.test(wxml)
    && /class="pc-ph-icon"/.test(wxml)
    && /\.pc-ph-icon::before/.test(wxss)
    && /\.pc-ph-icon::after/.test(wxss);
}
function custNameNeutral(src) {
  const m = src.match(/\.o-cust-name\s*\{[^}]*\}/);
  return !!m && !/15803D/i.test(m[0]) && /font-weight:\s*700/.test(m[0]);
}

/* ── ① P0-1 状态条副行 ───────────────────────────────── */
t('P0-1 状态条只留快照时间 + 刷新按钮，已移除定时同步提醒副行', () => {
  ok(barFixed(idxWxml), '状态条结构不符合 P0-1');
});
t('P0-1 cron 正常态文案已压缩（不再带 8:00–19:00 括号）', () => {
  ok(cronShort(idxJs), 'cron 文案未压缩或压缩写法不符');
});

/* ── ② P0-2 购物车空态 ───────────────────────────────── */
t('P0-2 空态有「去逛逛」按钮 + 隐藏悬空输入框 + switchTab 回首页', () => {
  const s = cartEmptyAction(cartWxml, cartJs);
  ok(s.all, '空态三要素不全', JSON.stringify(s));
});

/* ── ③ P0-3 商品图占位 ───────────────────────────────── */
t('P0-3 占位块不再印型号，改为纯色底 + 简笔图标', () => {
  ok(placeholderClean(cardWxml, cardWxss), '商品图占位仍不合规');
});

/* ── ④ P0-4 订单客户名颜色 ───────────────────────────── */
t('P0-4 客户名改中性色、保留加粗、不再占用绿色', () => {
  ok(custNameNeutral(orderWxss), '客户名颜色未改或误删加粗');
});

/* ── ⑤ 反向注入自证：把旧值喂给判据必须变红 ────────────── */
t('反向注入：旧值必须被判据拒绝（防假绿）', () => {
  ok(!barFixed(idxWxml.replace('库存快照 {{stockAtText}}', '库存快照 {{x}}')), 'P0-1 判据失效：去掉快照时间竟然通过');
  const oldSub = idxWxml.replace('</block>', "<text class=\"stock-bar-sub\">{{stockCronNote}}</text></block>");
  ok(!barFixed(oldSub), 'P0-1 判据失效：恢复定时同步提醒副行竟然通过');

  ok(!cronShort("note = '后台自动同步 ' + stockTimeText(at) + ' · 每小时一次（8:00–19:00）'"), 'P0-1b 判据失效：旧括号文案竟然通过');

  const oldCart = cartWxml
    .replace(/<view class="quote-wrap" wx:if="\{\{items\.length\}\}">/, '<view class="quote-wrap">')
    .replace(/class="empty-go"[^>]*>\s*去逛逛/, 'class="empty-go">去下单');
  ok(!cartEmptyAction(oldCart, cartJs).all, 'P0-2 判据失效：旧空态竟然通过');

  const oldCard = cardWxml.replace(/class="pc-placeholder"[^>]*><view class="pc-ph-icon"><\/view><\/view>/, 'class="pc-placeholder">{{product.model}}</view>');
  ok(!placeholderClean(oldCard, cardWxss), 'P0-3 判据失效：型号占位竟然通过');

  ok(!custNameNeutral('.o-cust-name { font-size: 30rpx; font-weight: 700; color: #15803D; }'), 'P0-4 判据失效：绿色客户名竟然通过');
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
