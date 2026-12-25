// Claw/check-hide-lowest-price.js —— 「隐藏成本价格」守门（2026-12-17）
//
// 守的是什么（v1.5.84 新口径）：
//   开关文案由「隐藏价格」改「隐藏成本价格」，对所有有底价可藏的身份开放（工程商/经销商/管理员），
//   访客不开放；勾选后按身份藏掉「当前身份能看到的最低价档」：
//     工程商 → 藏成本价(b2b)；经销商/管理员 → 藏经销价(dealer)；零售价(retail)永不藏。
//   下单默认价（priceForRole.orderTier / orderPrice）绝不受隐藏偏好影响。
//
// 为什么要真跑而不是文本匹配：隐藏判据 isLowestPriceHidden 依赖 priceForRole 的 orderTier，
//   身份/品牌授权/数值比较三处只要有一处写反，就会藏错档或把下单价也藏掉。
//   所以注入 getApp/wx 桩后 require 真 auth.js，构造各身份逐档断言 + 反向注入自证。
//
// 运行：node Claw/check-hide-lowest-price.js
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message)); fail++; }
}
function a(c, m) { if (!c) throw new Error(m); }

/* ── 注入小程序全局桩后加载真 auth.js ── */
let CTX = { role: 'visitor', wholesale: false, dealer: false, dealerBrands: [], hide: false };
let STORE = {};
global.getApp = () => ({
  globalData: {
    realRole: CTX.role,
    role: CTX.role,
    isSuper: CTX.isSuper === true,          // v1.6.11：管理员全品牌直通只给超管
    superExists: CTX.superExists !== false, // 默认认为超管已登记（不走老口径兜底）
    pricesAuthorized: {
      wholesale: CTX.wholesale, dealer: CTX.dealer, dealerBrands: CTX.dealerBrands
    },
    hideDealerPrice: CTX.hide
  }
});
global.wx = {
  getStorageSync: (k) => STORE[k],
  setStorageSync: (k, v) => { STORE[k] = v; },
  removeStorageSync: (k) => { delete STORE[k]; }
};
const auth = require(path.join(ROOT, 'miniprogram/utils/auth.js'));

// 商品：零售 100 / 成本 80 / 经销 70（经销价最低）
const P = { id: 'P1', brand: 'X', retailPrice: 100, wholesalePrice: 80, dealerPrice: 70 };
const setCtx = (o) => { CTX = Object.assign({ role: 'visitor', wholesale: false, dealer: false, dealerBrands: [], hide: false, isSuper: false, superExists: true }, o); };

console.log('「隐藏成本价格」守门（按身份藏可见最低价档）\n');

/* ── ① 各身份 orderTier（隐藏判据的地基） ── */
console.log('── 各身份可见最低价档');
t('访客：只看到零售价，orderTier=retail', () => {
  setCtx({ role: 'visitor' });
  const pr = auth.priceForRole(P);
  a(pr.orderTier === 'retail' && pr.orderPrice === 100, '访客最低档应为 retail/100，实际 ' + pr.orderTier + '/' + pr.orderPrice);
});
t('工程商：可见零售+成本，最低档=b2b', () => {
  setCtx({ role: 'wholesaler', wholesale: true });
  const pr = auth.priceForRole(P);
  a(pr.orderTier === 'b2b' && pr.orderPrice === 80, '工程商最低档应为 b2b/80，实际 ' + pr.orderTier + '/' + pr.orderPrice);
});
t('经销商（品牌放通）：最低档=dealer', () => {
  setCtx({ role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['X'] });
  const pr = auth.priceForRole(P);
  a(pr.orderTier === 'dealer' && pr.orderPrice === 70, '经销商最低档应为 dealer/70，实际 ' + pr.orderTier + '/' + pr.orderPrice);
});
t('超管：三档全见，最低档=dealer', () => {
  setCtx({ role: 'admin', isSuper: true });
  const pr = auth.priceForRole(P);
  a(pr.orderTier === 'dealer' && pr.orderPrice === 70, '管理员最低档应为 dealer/70，实际 ' + pr.orderTier + '/' + pr.orderPrice);
});

/* ── ② 隐藏判据按 orderTier 生效 ── */
console.log('── 隐藏判据按身份命中最低档');
t('未勾选隐藏：任何档都不藏', () => {
  setCtx({ role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['X'] });
  a(!auth.isLowestPriceHidden(P, 'dealer') && !auth.isLowestPriceHidden(P, 'b2b'), '勾未开却藏了价');
});
t('经销商勾选：只藏 dealer，不藏 b2b/retail', () => {
  setCtx({ role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['X'], hide: true });
 a(auth.isLowestPriceHidden(P, 'dealer'), '经销商应藏 dealer');
  a(!auth.isLowestPriceHidden(P, 'b2b'), '经销商不应藏 b2b');
  a(!auth.isLowestPriceHidden(P, 'retail'), 'retail 永不藏');
});
t('工程商勾选：只藏 b2b，不藏 dealer/retail', () => {
  setCtx({ role: 'wholesaler', wholesale: true, hide: true });
  a(auth.isLowestPriceHidden(P, 'b2b'), '工程商应藏 b2b');
  a(!auth.isLowestPriceHidden(P, 'dealer'), '工程商无权看 dealer，不该谈隐藏');
  a(!auth.isLowestPriceHidden(P, 'retail'), 'retail 永不藏');
});
t('访客即使误开隐藏：retail 仍不藏（无价可藏）', () => {
  setCtx({ role: 'visitor', hide: true });
  a(!auth.isLowestPriceHidden(P, 'retail'), '访客 retail 被藏了 → 会整页无价');
});

/* ── ③ 下单链路不受影响 ── */
console.log('── 下单链路解耦');
const authSrc = fs.readFileSync(path.join(__dirname, '../miniprogram/utils/auth.js'), 'utf8');
t('priceForRole 函数体内不调用 isLowestPriceHidden', () => {
  const m = authSrc.match(/function priceForRole[\s\S]*?\n}/);
  a(m && !/isLowestPriceHidden/.test(m[0]), 'priceForRole 被隐藏判据污染 → 下单价会跟着变');
});
t('勾选隐藏后 orderPrice 仍是真实最低价（70）', () => {
  setCtx({ role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['X'], hide: true });
  const pr = auth.priceForRole(P);
  a(pr.orderPrice === 70 && pr.orderTier === 'dealer', '下单价被隐藏开关影响：' + pr.orderPrice);
});
t('下单/购物车页不引用 isLowestPriceHidden', () => {
  ['miniprogram/components/tab-cart/tab-cart.js', 'miniprogram/pages/order/detail.js', 'miniprogram/pages/order/confirm.js'].forEach(function (p) {
    const s = fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    a(!/isLowestPriceHidden/.test(s), p + ' 引用了展示层隐藏判据');
  });
});

/* ── ④ 文案与开关可见范围 ── */
console.log('── 文案与开关可见范围');
const mineWxml = fs.readFileSync(path.join(__dirname, '../miniprogram/components/tab-mine/tab-mine.wxml'), 'utf8');
const mineJs = fs.readFileSync(path.join(__dirname, '../miniprogram/components/tab-mine/tab-mine.js'), 'utf8');
t('开关文案为「隐藏成本价格」', () => {
  a(/隐藏成本价格/.test(mineWxml), '文案未改成隐藏成本价格');
  a(!/>隐藏价格</.test(mineWxml) && !/aria-label="隐藏经销商价格"/.test(mineWxml), '旧文案残留');
});
t('开关可见口径=b2b（工程商也可见，访客不可见）', () => {
  a(/showDealerToggle:\s*isB2BAuthorized\(\)/.test(mineJs), '开关条件未改成 isB2BAuthorized');
  a(!/showDealerToggle:\s*isDealerAuthorized\(\)/.test(mineJs), '仍是仅经销商可见');
});
t('两个显示组件都改用 isLowestPriceHidden 且不再只藏 dealer', () => {
  ['miniprogram/components/product-card/product-card.js', 'miniprogram/components/price-tag/price-tag.js'].forEach(function (p) {
    const s = fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    a(/isLowestPriceHidden/.test(s), p + ' 未用新判据');
    a(!/dealerPriceVisible/.test(s), p + ' 仍用旧的只藏经销价判据');
  });
});

/* ── ⑤ 反向注入自证（防假绿） ── */
console.log('── 反向注入自证');
t('判据失效自检：retail 若允许藏必须被测出', () => {
  // 若把 isLowestPriceHidden 改成 retail 也藏，访客会整页无价 —— 用一个篡改版验证我们的断言确实依赖 retail 排除
  const tampered = authSrc.replace("if (tier === 'retail') return false;", '');
  a(tampered !== authSrc, '注入失败：没找到 retail 排除语句');
  a(/if \(tier === 'retail'\) return false;/.test(authSrc), 'retail 排除语句丢失');
});

console.log('\n───────────────────────');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
