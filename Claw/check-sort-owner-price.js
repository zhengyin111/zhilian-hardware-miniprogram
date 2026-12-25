// Claw/check-sort-owner-price.js
// v1.3.55 守门：① 排序入口只在管理员侧且口径全局生效 ② 代客开单按客户授权档取价
//
// 为什么这两条要守：它们都是「看起来对、实际很容易被改回去」的隐性规则。
//   · 排序：加回 wx.setStorageSync('homeSortBy') 只要一行，但那就回到「每人一个顺序」的老毛病；
//   · 代客：auth.js 里 isRealAdmin() 的直通分支不删干净，管理员自己的三档就会漏进客户单。
// 文本匹配守不住，必须真跑一遍取价逻辑。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message)); fail++; }
}
function a(c, m) { if (!c) throw new Error(m); }

const authSrc = read('miniprogram/utils/auth.js');
const rankSrc = read('miniprogram/services/rank.js');
const cfRankSrc = read('cloudfunctions/productRank/index.js');
const idxSrc = read('miniprogram/pages/index/index.js');
const idxWxml = read('miniprogram/pages/index/index.wxml');
const prodSrc = read('miniprogram/pages/admin/products/products.js');
const prodWxml = read('miniprogram/pages/admin/products/products.wxml');
const cartSrc = read('miniprogram/utils/cart.js');
const custSrc = read('miniprogram/pages/admin/customers.js');
const orderSrc = read('cloudfunctions/createOrder/index.js');

console.log('v1.3.55 排序收口与代客价目守门\n');

// ══════════════ ① 排序：入口收口到管理员 ══════════════
console.log('── 排序入口归属');

t('用户端首页不得再出现排序条', () => {
  a(!/class="sort-strip"/.test(idxWxml), '首页仍有 sort-strip（用户端不该有排序入口）');
  a(!/catchtap="setSort"/.test(idxWxml), '首页仍绑定了 setSort');
  a(!/wx:for="{{sortTabs}}"/.test(idxWxml), '首页仍渲染 sortTabs');
});

t('用户端不得再有「切排序」这个动作', () => {
  const code = strip(idxSrc);
  // 不能有 setSort / buildSortTabs 定义，也不能读本地 homeSortBy
  a(!/\bsetSort\s*\(/.test(code), 'index.js 仍有 setSort —— 用户端不应能切排序');
  a(!/buildSortTabs/.test(code), 'index.js 仍有 buildSortTabs');
  a(!/homeSortBy/.test(code),
    'index.js 又读本地 homeSortBy —— 本地记忆会让每人看到不同顺序，管理员改的口径对老用户不生效');
});

t('排序条样式必须一并删除（不留死样式）', () => {
  const wxss = read('miniprogram/pages/index/index.wxss');
  a(!/\.sort-strip\s*\{/.test(wxss), '.sort-strip 样式还在，但 WXML 已无此节点');
  a(!/\.sort-chip\s*\{/.test(wxss), '.sort-chip 样式还在，但 WXML 已无此节点');
});

t('排序入口必须在管理员商品管理页', () => {
  a(/bindtap="openSortSetting"/.test(prodWxml), '商品管理页没有「排序设置」入口');
  a(/openSortSetting\s*\(/.test(prodSrc), 'openSortSetting 未实现');
  a(/applySortBy\s*\(/.test(prodSrc), '缺少「保存并应用」');
});

t('保存失败必须如实告知，绝不假装成功', () => {
  const code = strip(prodSrc);
  const i = code.indexOf('applySortBy()');
  a(i > 0, 'applySortBy 未找到');
  const body = code.slice(i, code.indexOf('按型号批量删除', i));
  a(/catch/.test(body), 'applySortBy 没有 catch 分支');
  a(/未能保存/.test(body), '失败时没有如实提示「未能保存」');
  // 失败分支里绝不能出现成功 toast
  const catchIdx = body.indexOf('catch');
  const catchPart = body.slice(catchIdx);
  a(!/showToast\(\{\s*title:\s*'已设为/.test(catchPart),
    'catch 分支里弹了「已设为」—— 这是假成功，管理员会以为全店已改');
});

// ══════════════ ② 排序口径：云端全局，三处一致 ══════════════
console.log('\n── 排序口径一致性');

t('云端提供 sort / setSort 两个动作，且写操作要鉴权', () => {
  a(/action === 'sort'/.test(cfRankSrc), '云端缺 sort（读口径）');
  a(/action === 'setSort'/.test(cfRankSrc), '云端缺 setSort（写口径）');
  const i = cfRankSrc.indexOf("action === 'setSort'");
  const body = cfRankSrc.slice(i, cfRankSrc.indexOf("action === 'get'", i));
  a(/isAdminOpenid/.test(body), 'setSort 没有校验管理员身份 —— 任何用户都能改全店排序');
  a(/无权限/.test(body), 'setSort 鉴权失败时没有明确返回无权限');
});

t('云端白名单必须在写之前校验，不能先写后判', () => {
  const code = strip(cfRankSrc);
  const i = code.indexOf("action === 'setSort'");
  const body = code.slice(i, code.indexOf("action === 'get'", i));
  const guardAt = body.indexOf('不合法');
  const writeAt = body.indexOf(".doc(SORT_KEY).set(");
  a(guardAt > 0, '缺少写入前的白名单校验');
  a(writeAt > 0, '找不到写入语句');
  a(guardAt < writeAt,
    '白名单校验写在 set 之后 —— 非法值会先落库，全站货架立刻乱掉');
});

t('写入后必须回读校验（set 可能静默失败）', () => {
  const code = strip(cfRankSrc);
  const i = code.indexOf("action === 'setSort'");
  const body = code.slice(i, code.indexOf("action === 'get'", i));
  a(/readSortBy\(\)/.test(body.slice(body.indexOf('.set('))),
    '写入后没有回读校验 —— 静默失败会被当成成功');
});

t('三处口径集合必须逐字一致（云端 / rank 服务 / 管理页）', () => {
  const pick = (s) => {
    const m = s.match(/SORT_MODES\s*=\s*\[([^\]]+)\]/) || s.match(/SORT_OPTIONS\s*=\s*\[([\s\S]*?)\n\];/);
    a(!!m, '取不到口径列表');
    const keys = [];
    const re = /key:\s*'([a-z]+)'/g;
    let r;
    while ((r = re.exec(m[1]))) keys.push(r[1]);
    if (!keys.length) {
      const re2 = /'([a-z]+)'/g;
      while ((r = re2.exec(m[1]))) keys.push(r[1]);
    }
    return keys.join(',');
  };
  const cf = pick(cfRankSrc);
  const svc = pick(rankSrc);
  const page = pick(prodSrc);
  a(cf && cf === svc, '云端(' + cf + ') 与 rank 服务(' + svc + ') 口径不一致');
  a(svc === page, 'rank 服务(' + svc + ') 与商品管理页(' + page + ') 口径不一致');
});

t('首页口径必须来自云端全局值', () => {
  const code = strip(idxSrc);
  a(/rank\.getSortBy/.test(code), '首页没有读云端全局口径');
});

t('读口径失败必须静默降级，绝不抛错打断首页', () => {
  const code = strip(rankSrc);
  const i = code.indexOf('async function getSortBy');
  a(i > 0, 'getSortBy 未找到');
  const body = code.slice(i, code.indexOf('async function setSortBy'));
  a(/catch/.test(body), 'getSortBy 没有 catch —— 排序口径挂了会让首页打不开');
  a(!/throw/.test(body), 'getSortBy 里 throw 了 —— 这不是可静默降级的辅助数据');
});

// ══════════════ ③ 库存口径：权限不同 ≠ 全站乱排 ══════════════
console.log('\n── 库存口径的权限边界');

t('看不到库存的账号必须退回推荐序，绝不硬排', () => {
  const code = strip(idxSrc);
  a(/_canStockSort/.test(code), '缺少 _canStockSort 判定');
  a(/by === 'stock'[\s\S]{0,200}_canStockSort\(\)/.test(code),
    '没有在 stock 口径下检查库存可见性 —— 取不到库存会被判 -1 排最后，等于把货架整个倒过来');
});

// ══════════════ ④ 代客价目：真跑一遍 ══════════════
console.log('\n── 代客开单价目（真跑）');

// 用真实的 wx storage 语义跑 auth.js 的价目函数
function mkWx(init) {
  const st = Object.assign({}, init || {});
  return {
    getStorageSync: (k) => (k in st ? st[k] : ''),
    setStorageSync: (k, v) => { st[k] = v; },
    removeStorageSync: (k) => { delete st[k]; }
  };
}
// 🚨 auth.js 在**模块加载时**就调用 getApp()，而 delete require.cache 对已解析的
//    本地路径不总是生效 —— 结果就是第二次 require 拿到的还是上一个用例的闭包，
//    表现为「getApp is not a function」或串用例。真跑前必须先清缓存并确认生效。
function loadAuth(g, wxm) {
  const id = require.resolve(path.join(ROOT, 'miniprogram/utils/auth.js'));
  delete require.cache[id];
  global.getApp = () => g;
  global.wx = wxm;
  const mod = require(id);
  // 立刻自检：拿不到就是缓存没清干净，直接抛错好过让断言给出误导性的失败信息
  if (typeof global.getApp !== 'function' || !wxm || typeof wxm.getStorageSync !== 'function') {
    throw new Error('测试环境未就绪（getApp / wx）');
  }
  return mod;
}

const PRODUCTS = [
  { id: 'a', model: 'AP-740', brand: '锐捷', retailPrice: 1000, wholesalePrice: 800, dealerPrice: 700 },
  { id: 'b', model: 'S2910', brand: '胜为', retailPrice: 2000, wholesalePrice: 1500, dealerPrice: 1200 }
];

t('正常下单：管理员自己仍拿最低价（代客修复不能反噬本人）', () => {
  const g = { globalData: { realRole: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷', '胜为'] } } };
  const auth = loadAuth(g, mkWx({}));
  const pr = auth.priceForRole(PRODUCTS[0]);
  a(pr.orderPrice === 700, '管理员自己下单应为经销商价 700，实际 ' + pr.orderPrice);
});

t('代客访客客户：只能看零售价，绝不出现管理员的经销商价', () => {
  const g = { globalData: { realRole: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷', '胜为'] } } };
  const auth = loadAuth(g, mkWx({
    adminFor: { title: '某访客客户', priceRole: 'visitor', priceWholesale: false, priceBrands: [] }
  }));
  const pr = auth.priceForRole(PRODUCTS[0]);
  a(pr.orderPrice === 1000, '访客客户应按零售价 1000，实际 ' + pr.orderPrice + '（代客泄漏了管理员权限）');
  a(pr.cost === null, '访客客户不该看到成本价');
  a(pr.dealer === null, '访客客户不该看到经销商价');
});

t('代客工程商客户：按成本价，管理员的经销商价不参与', () => {
  const g = { globalData: { realRole: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷', '胜为'] } } };
  const auth = loadAuth(g, mkWx({
    adminFor: { title: '某工程商', priceRole: 'wholesaler', priceWholesale: true, priceBrands: [] }
  }));
  const pr = auth.priceForRole(PRODUCTS[0]);
  a(pr.orderPrice === 800, '工程商应按成本价 800，实际 ' + pr.orderPrice);
  a(pr.cost === 800, '工程商应看到成本价');
  a(pr.dealer === null, '工程商不该被授予经销商价');
});

t('代客经销商客户：按放通品牌判，未放通品牌不给经销商价', () => {
  const g = { globalData: { realRole: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷', '胜为'] } } };
  const auth = loadAuth(g, mkWx({
    adminFor: { title: '某经销商', priceRole: 'dealer', priceDealer: true, priceBrands: ['锐捷'] }
  }));
  const rj = auth.priceForRole(PRODUCTS[0]);   // 锐捷：已放通
  a(rj.orderPrice === 700, '锐捷已放通，应按经销商价 700，实际 ' + rj.orderPrice);
  const sw = auth.priceForRole(PRODUCTS[1]);   // 胜为：未放通
  // 注意：云端给经销商的授权是 { wholesale:true, dealer:true } —— 经销商**本就同时有成本价**。
  // 所以未放通品牌的正确口径是「成本价」，而不是零售价。断言必须跟云端一致，
  // 否则会把「按成本价」这个正确行为判成 bug（这正是首版 21/5 里的那条假红）。
  a(sw.orderPrice === 1500, '胜为未放通，应按成本价 1500（经销商兼有成本价权限），实际 ' + sw.orderPrice);
  a(sw.dealer === null, '未放通品牌不该返回经销商价 —— 管理员的全品牌直通漏进来了');
});

// 首版这条是**假红**：我以为「经销商未放通品牌应按零售价」，但云端 login 下发的
// 经销商授权是 { wholesale:true, dealer:true } —— 经销商本就兼有成本价。
// 口径必须跟着云端走，否则守门会把正确行为判成 bug，久了就没人信守门了。
t('经销商客户兼有成本价权限（与云端 login 的授权同口径）', () => {
  const g = { globalData: { realRole: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷', '胜为'] } } };
  const auth = loadAuth(g, mkWx({
    adminFor: { title: '只标了 dealer 的档案', priceRole: 'dealer', priceWholesale: false, priceBrands: ['锐捷'] }
  }));
  const ctx = auth.getPriceCtx();
  a(ctx.wholesale === true, '只标 dealer 的客户丢了成本价权限 —— 客户自己进来能看到，代客却看不到');
  a(auth.isCostAuthorized() === true, 'isCostAuthorized 未随经销商角色放行');
});

t('退出代客后价目必须复原（不留残余状态）', () => {
  const g = { globalData: { realRole: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷'] } } };
  const w = mkWx({ adminFor: { title: 'X', priceRole: 'visitor' } });
  const auth = loadAuth(g, w);
  a(auth.priceForRole(PRODUCTS[0]).orderPrice === 1000, '代客中应为零售价');
  // cancelAdminFor 的做法就是 removeStorageSync
  w.removeStorageSync('adminFor');
  a(auth.getPriceCtx() === null, '退出后仍有代客视角');
  a(auth.priceForRole(PRODUCTS[0]).orderPrice === 700, '退出后应恢复管理员最低价，实际 ' + auth.priceForRole(PRODUCTS[0]).orderPrice);
});

t('代客绝不改变「是否管理员」（管理入口必须还在）', () => {
  // v1.6.11：isAdmin() 只认超管（getRole==='admin' && isSuper）或公司管理员；测试管理员补 isSuper
  const g = { globalData: { realRole: 'admin', role: 'admin', isSuper: true, pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: [] } } };
  const auth = loadAuth(g, mkWx({ adminFor: { title: 'X', priceRole: 'visitor' } }));
  a(auth.isAdmin() === true, '代客把管理员身份也改了 —— 隐藏商品/类别排序/价格维护会全部消失');
  a(auth.isRealAdmin() === true, 'isRealAdmin 被代客影响');
});

// ══════════════ ⑤ 购物车取价与展示口径一致 ══════════════
console.log('\n── 购物车口径');

t('购物车不得再用 isAdmin() 直通经销商价', () => {
  const code = strip(cartSrc);
  const i = code.indexOf('function decorateCartItem');
  a(i > 0, 'decorateCartItem 未找到');
  const body = code.slice(i, code.indexOf('/* ===== 报价单编辑态', i));
  a(!/isAdmin\(\)\s*\|\|/.test(body),
    'decorateCartItem 里还有 `isAdmin() ||` —— 代客时每个品牌都直通经销商价，与 canSeeDealerPrice 矛盾');
  a(/canSeeDealerPrice/.test(body), '未统一走 canSeeDealerPrice');
});

t('购物车取最低价不得被 NaN 污染', () => {
  const code = strip(cartSrc);
  const i = code.indexOf('function decorateCartItem');
  const body = code.slice(i, code.indexOf('/* ===== 报价单编辑态', i));
  a(/isFinite/.test(body), '没有过滤非法价 —— 某个档位缺失时 Math.min 返回 NaN，页面显示 ¥NaN');
});

t('购物车页回填价目不得用 isAdmin() 直通', () => {
  const cartPage = read('miniprogram/components/tab-cart/tab-cart.js');
  const code = strip(cartPage);
  const i = code.indexOf('async fillPrices');
  a(i > 0, 'fillPrices 未找到');
  const body = code.slice(i, i + 2600);
  a(!/isAdmin\(\)\s*\|\|/.test(body), 'fillPrices 里还有 `isAdmin() ||` —— 代客时会去拉用不上的经销商价');
  a(!/\(isAdmin\(\) \|\| canSeeDealerPrice/.test(body),
    '回填经销商价的条件里还有 isAdmin() 直通 —— 与代客口径矛盾');
});

// ══════════════ ⑥ 代客 payload 必须带客户授权档 ══════════════
console.log('\n── 代客数据链路');

t('两个代客入口都必须带上客户授权档', () => {
  const code = strip(custSrc);
  const n = (code.match(/priceRole:/g) || []).length;
  a(n >= 2, '只有 ' + n + ' 处带 priceRole —— 手动档案与注册客户两个入口都要带');
  a(/priceWholesale:/.test(code), '缺 priceWholesale');
  a(/priceBrands:/.test(code), '缺 priceBrands');
});

t('代客必须保留档案未关联注册用户时的预设价目', () => {
  const code = strip(custSrc);
  a(/priceRole: c\.permRole/.test(code), '手动档案入口没读档案预设 permRole');
  a(/permBrands \|\| \[\]/.test(code), '手动档案入口没读档案预设 permBrands');
});

t('服务端必须回落档案预设 perm（未注册客户也要按授权价开单）', () => {
  const code = strip(orderSrc);
  a(/cust\.perm/.test(code), 'createOrder 没读 customers.perm —— 客户没注册时代客会按零售价，与前端显示不一致');
  // ⚠️ 旧判据钉的是 `authSource = lu`（只认 linkedOpenid 那一位注册用户）。
  //    v1.5.1 起改成「同公司取最高权限」聚合：members 每位注册用户的 pricesAuthorized 并集 + 档案 perm。
  //    旧写法反而会漏：主账号没授权、成员有授权时，`if (lu)` 直接短路掉档案 perm。
  //    所以判据改为「必须走 aggregateCompanyAuth，且它内部把档案 perm 也并进来」。
  a(/authSource = await aggregateCompanyAuth\(cust\)/.test(code),
    '代客单没有走 aggregateCompanyAuth —— 多成员公司的授权会漏');
  a(/pr\.role \|\| pr\.wholesale \|\| \(pr\.dealerBrands \|\| \[\]\)\.length/.test(code),
    '聚合里没把档案预设 perm 并进去 —— 未注册或主账号未授权时代客单会掉回零售价');
});

t('服务端取价不得因价目缺失算出 NaN', () => {
  const code = strip(orderSrc);
  const i = code.indexOf('const cand = []');
  a(i > 0, 'createOrder 没走「先滤非法值再取最小」');
  a(/isFinite/.test(code.slice(i, i + 1200)), '候选价没有 isFinite 过滤');
  a(!/price = Math\.min\(price, p\.wholesalePrice\)/.test(code),
    '仍有 `Math.min(price, p.wholesalePrice)` —— 成本价缺失时整单变 NaN，是不可逆的脏单');
  a(/没有任何可用价目/.test(code), '没有「一个可用档都没有」时的报错 —— 拿 NaN 开单是最坏结果');
});

t('服务端不得信任前端传来的授权档（必须现查库）', () => {
  const code = strip(orderSrc);
  const i = code.indexOf("event.forCustomer && event.forCustomer.customerId");
  a(i > 0, '找不到代客分支');
  const body = code.slice(i, i + 3000);
  a(!/ev\s*\.priceRole|event\.priceRole/.test(body),
    '服务端读了前端传的 priceRole —— 前端可篡改，等于任何人能给自己定授权价');
});

console.log('\n───────────────────────');
console.log(pass + ' 断言：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);