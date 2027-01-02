// Claw/check-stock-auto-align.js —— v1.5.7「库存状态条显示上一次刷新时间（含每小时自动同步）」守门。
//
// 为什么必须守：这条链路退化**不会报错**，只会「时间不动」——
//   云端 erpApi 每小时（8~19 点整点）自动同步库存，但首页原来只在
//   「进页面 / 手动点刷新」时读一次快照。用户开着页面不动，15:00 云端明明刷过了，
//   状态条还停在 14:2x，看起来就像「只有我点那一下才算刷新」，也看不出数据正在变旧。
//   这种问题只能靠断言钉住：什么时候该去读、什么时候绝不能多读、读回来什么该变什么不该变。
//
// 覆盖：
//  ① stockAgeText 的边界（刚刚 / 分钟 / 小时 / 天 / 服务端时钟略快不出现负数）
//  ② 非管理员不启动、不请求（库存条对普通用户根本不显示）
//  ③ 非同步时段（8 点前 / 19 点后）不请求 —— 云端那时本来就不跑
//  ④ 整点窗口外（0~1 分、10 分以后）不请求
//  ⑤ 快照还没跨过本整点 → 请求一次（云端可能刚跑，必须追）
//  ⑥ 快照已跨过本整点 → 不再请求（读到了就别重复打云函数）
//  ⑦ 3 分钟内不重复请求（窗口 2~9 分钟 → 最多 3 次尝试，不能每分钟一次）
//  ⑧ 手动同步进行中不插队
//  ⑨ 静默对齐且快照没变 → 只更新时间文案，**不重排列表**（用户不能感到列表在跳）
//  ⑩ 静默对齐失败 → 不留红字、不破坏原有状态（自动失败不该打扰人）
//  ⑪ 静默对齐拿到新快照 → 更新时间与库存，并重排一次
//  ⑫ 源码守卫：onShow 起、onHide/onUnload 停；WXML 用上相对时间；WXSS 有对应样式
//
// 运行：node Claw/check-stock-auto-align.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const INDEX_JS = path.join(ROOT, 'miniprogram/pages/index/index.js');
const WXML = path.join(ROOT, 'miniprogram/pages/index/index.wxml');
const WXSS = path.join(ROOT, 'miniprogram/pages/index/index.wxss');
const STOCK_JS = path.join(ROOT, 'miniprogram/services/stock.js');

const idxSrc = fs.readFileSync(INDEX_JS, 'utf8');
const wxmlSrc = fs.readFileSync(WXML, 'utf8');
const wxssSrc = fs.readFileSync(WXSS, 'utf8');

const { stockAgeText } = require(STOCK_JS);

let pass = 0, fail = 0;
// 🚨 队列式：loadStock / tick 是异步的，若 t() 直接跑 .then 里的断言，
//    会在 process.exit 之后才执行 —— 那种「测试」永远绿，等于没有（本项目踩过）。
const queue = [];
function t(name, fn) { queue.push([name, fn]); }

// 固定时钟：tick 的判断全靠「现在几点」，不控时钟就没法测。
const RealDate = Date;
function at(y, mo, d, h, mi, fn) {
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(y, mo - 1, d, h, mi, 0, 0);
      else super(...args);
    }
    static now() { return new RealDate(y, mo - 1, d, h, mi, 0, 0).getTime(); }
  }
  global.Date = FakeDate;
  const restore = () => { global.Date = RealDate; };
  // 🚨 异步用例必须等 promise 落地再还原时钟：否则 await 之后的断言跑在真实时间下
  //    （「33 分钟前」会变成「8 小时前」，看上去像业务错了，其实是假时钟提前失效）。
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') {
    return out.then((v) => { restore(); return v; }, (e) => { restore(); throw e; });
  }
  restore();
  return out;
}
const ts = (y, mo, d, h, mi) => new RealDate(y, mo - 1, d, h, mi, 0, 0).getTime();

// ── harness：真实加载页面，只把外部依赖换成可观测的桩 ──
const ERP = { calls: 0, res: null };
// 按需自愈（v1.5.63）：云端接手补刷的调用次数。旧口径靠 driveJob 前端接力，已废弃。
const ENSURE = { calls: 0 };
let applyCount = 0;

function makePage(opt) {
  const o = opt || {};
  ERP.calls = 0;
  ENSURE.calls = 0;
  ERP.res = o.erpRes || { success: true, map: { 'a': { qty: 3 } }, updatedAt: ts(2026, 10, 30, 9, 0) };
  applyCount = 0;

  const orig = Module._load;
  let pageDef = null;
  Module._load = function (request) {
    if (request.indexOf('services/product') >= 0) return {
      getAllProducts: async () => [], loadProductsInc: async () => ({}),
      peekProducts: () => [], peekProductsLoose: () => [], filterVisible: (l) => l,
      getLastLoadMode: () => 'incr', commitProducts: () => {},
      subscribeProducts: () => () => {}, invalidateProducts: () => {},
      fetchByCategory: async () => [], getDataSource: () => 'cloud',
      getLastErrorText: () => '', getProductsHealth: () => null
    };
    if (request.indexOf('services/rank') >= 0) return {
      getRank: async () => ({}), getLocal: () => ({}), subscribe: () => () => {},
      mark: () => {}, bumpLocal: () => {}, flushNow: () => {}, getSortBy: async () => 'default'
    };
    if (request.indexOf('utils/cloud') >= 0) return { callFunction: async () => ({}) };
    if (request.indexOf('utils/clipboard') >= 0) return { copySimple: () => {} };
    if (request.indexOf('services/erp') >= 0) return {
      erpApiStockAll: async () => { ERP.calls++; return ERP.res; },
      // v1.5.63：云端按需自愈。真实实现 3 秒必然 reject，桩同样返回「永远不落地」，
      // 确保页面不会因为 await 它而卡住 tick。
      erpEnsureStock: () => { ENSURE.calls++; return new Promise(function () {}); },
      driveJob: async () => ({ ok: true })
    };
    if (request.indexOf('utils/share') >= 0) return { shareCard: () => ({}), timelineCard: () => ({}) };
    return orig.apply(this, arguments);
  };
  global.Page = (def) => { pageDef = def; };
  global.getApp = () => ({ globalData: { role: 'admin', pricesAuthorized: {}, isSuper: true } });
  global.wx = {
    getStorageSync: () => null, setStorageSync: () => {}, removeStorageSync: () => {},
    showToast: () => {}, showModal: () => {}, showLoading: () => {}, hideLoading: () => {},
    createSelectorQuery: () => ({ in: () => ({ select: () => ({ boundingClientRect: (f) => ({ exec: () => f(null) }) }) }) })
  };
  delete require.cache[require.resolve(INDEX_JS)];
  try { require(INDEX_JS); } finally { Module._load = orig; }

  const data = Object.assign({}, pageDef.data);
  const page = Object.assign({}, pageDef, {
    data,
    setData(patch, cb) { Object.assign(data, patch); if (cb) cb(); }
  });
  // 重排会发生副作用（品牌、类别、渲染副本）：这里只数次数，断言「该不该重排」
  page.applyFilter = async () => { applyCount++; };
  page.all = [{ id: 'p1', model: 'A', categoryId: 'c1' }];
  page._cats = [{ id: 'c1', name: '交换机' }];
  page.data.isAdmin = o.isAdmin !== false;
  // v1.8.63：库存数字只给超管/平台管理员 —— 本组用例全按「管理员」口径造数据，同步置 canSeeStockNum
  page.data.canSeeStockNum = o.isAdmin !== false;
  page.data.stockOk = o.stockOk !== false;
  page.data.stockAt = o.stockAt != null ? o.stockAt : ts(2026, 10, 30, 8, 30);
  page.data.stockAtText = '昨天 08:30';
  page.data.stockNote = o.stockNote || '';
  return page;
}

console.log('v1.5.7 库存「上一次刷新时间」守门\n');

// ────────────────────────────────────────────
// ① 相对时间文案
// ────────────────────────────────────────────
console.log('① 相对时间文案（一眼能判断数据新不新）');
t('30 秒内 → 刚刚', () => at(2026, 10, 30, 15, 10, () => {
  assert.strictEqual(stockAgeText(ts(2026, 10, 30, 15, 9) + 30000), '刚刚');
}));
t('5 分钟 → 5 分钟前', () => at(2026, 10, 30, 15, 10, () => {
  assert.strictEqual(stockAgeText(ts(2026, 10, 30, 15, 5)), '5 分钟前');
}));
t('59 分钟仍是「分钟」档，60 分钟进位到「小时」', () => at(2026, 10, 30, 15, 10, () => {
  assert.strictEqual(stockAgeText(ts(2026, 10, 30, 14, 11)), '59 分钟前');
  assert.strictEqual(stockAgeText(ts(2026, 10, 30, 14, 10)), '1 小时前');
}));
t('跨天 → 1 天前', () => at(2026, 10, 30, 15, 10, () => {
  assert.strictEqual(stockAgeText(ts(2026, 10, 29, 14, 0)), '1 天前');
}));
t('服务端时钟略快（快照在未来）不显示负数', () => at(2026, 10, 30, 15, 10, () => {
  assert.strictEqual(stockAgeText(ts(2026, 10, 30, 15, 12)), '刚刚');
}));
t('没有时间戳 → 空串（不显示「NaN 分钟前」）', () => {
  assert.strictEqual(stockAgeText(0), '');
  assert.strictEqual(stockAgeText(null), '');
});

// ────────────────────────────────────────────
// ② 谁不该请求
// ────────────────────────────────────────────
console.log('\n② 不该发请求的情形（每一次都是白读一份大文档）');
t('非管理员：tick 不请求（库存条对他根本不显示）', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({ isAdmin: false });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0, '非管理员不该读库存快照');
}));
t('8 点前不请求（云端那时还没跑）', () => at(2026, 10, 30, 7, 30, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 29, 19, 0) });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0);
}));
// ⚠️ 判据跟着设计走（v1.5.7 起）：旧设计是「整点后第 2~9 分钟窗口内才读」，
//    窗口一错过就整小时追不上，正是「时间只对手动刷新有反应」的病根，已经废除。
//    现在的口径是「按时间差轮询」：白天任意分钟都可能读，但同一整点只补一次。
//    所以下面不再断言「某分钟绝对不请求」，而是断言「该补的补、不该补的不补」。
t('20 点后不请求（云端定时器只在 8~19 点整点跑，之后读到的还是旧值）', () => at(2026, 10, 30, 20, 30, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 19, 0) });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0);
}));
t('9:01 本整点还没捕获 → 立刻补读（旧窗口模式在这里会整小时追不上）', () => at(2026, 10, 30, 9, 1, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 8, 30) });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1, '本整点未捕获就该补读一次，实际 ' + ERP.calls);
}));
t('9:12（错过整点窗口）本整点仍未捕获 → 仍要补读一次', () => at(2026, 10, 30, 9, 12, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 8, 30) });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1, '错过窗口也要追上，实际 ' + ERP.calls);
}));
t('手动同步进行中不插队', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage();
  page._stockRefreshing = true;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0);
}));

// ────────────────────────────────────────────
// ③ 该请求 + 只请求一次
// ────────────────────────────────────────────
console.log('\n③ 该请求的时候（快照没跨过本整点就追一次）');
t('9:03、快照停在 8:30 → 读一次快照', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 8, 30) });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1, '应该读一次，实际 ' + ERP.calls);
}));
// 旧写法直接调 loadStock 再 tick，但 loadStock 不会置 _stockLastSilentAt（那是 tick 的职责），
// 于是 tick 认为「还没读过」又读一次 —— 测出来的是测试构造问题，不是产品行为。
// 现在按真实时序构造：tick 读过一次（时间戳已置）→ 同一整点内再 tick 不许重复读。
t('本整点已捕获且刚读过 → 同一小时不再读', () => at(2026, 10, 30, 9, 4, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 9, 0) });
  page._stockLastSilentAt = Date.now();            // 刚读过（<5 分钟）
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0, '本整点已拿到、且 5 分钟内读过，不该再读');
}));
// 上面那条同时被「60 秒冷却」和「已捕获」两个条件挡住，任一条都能让它变绿 ——
// 所以「已捕获」这一条单独钉一次：读在 3 分钟前（已过 60s 冷却），但本整点已拿到，
// 仍然不许再读。否则把 `stockAt < hourStart` 写成 `<=` 这种错（已拿到也算没拿到）
// 会每分钟多打一次云函数，而没有任何用例发现。
t('本整点已捕获（3 分钟前读过，已过 60s 冷却）→ 仍不再读', () => at(2026, 10, 30, 9, 4, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 9, 0) });
  page._stockLastSilentAt = Date.now() - 3 * 60 * 1000;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0, '本整点已拿到就不该再读（与冷却无关）');
}));
t('3 分钟内不重复请求（窗口内最多 3 次尝试）', () => at(2026, 10, 30, 9, 3, async () => {
  // 云端这次还没跑完，返回的仍是 8:30 那份
  const page = makePage({ stockAt: ts(2026, 10, 30, 8, 30), erpRes: { success: true, map: { a: { qty: 1 } }, updatedAt: ts(2026, 10, 30, 8, 30) } });
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1);
  page.tickStockAutoAlign();                       // 立刻再试（远小于一个 tick）
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1, '3 分钟内又读了一次 = 会每分钟打云函数');
}));

// 🚨 v1.5.76：上面那条只断「窗口内不重复」，**断不出闸到底多宽** —— 把闸改回写死 60s 它照样绿，
//    而线上就是「每分钟一次读」把额度烧穿的。所以这里把闸的宽度两头都钉死：
//    9 分钟前读过 → 不许读；31 分钟前读过（已过 30 分钟兜底复读）→ 必须读。改窄/改宽都会红。
//    v1.8.155（套餐减负）：tick 2 分钟→10 分钟，闸跟 STOCK_TICK_MS 走（=10 分钟），
//    另加 STOCK_RECHECK_MS=30 分钟兜底复读（本整点已捕获也每半小时校一次，防快照漂移）。
t('静默读闸 = 10 分钟（跟 STOCK_TICK_MS 走）：快照落后（本该补），但 9 分钟前刚读过 → 不许读', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 8, 30), erpRes: { success: true, map: { a: { qty: 1 } }, updatedAt: ts(2026, 10, 30, 8, 30) } });
  page._stockLastSilentAt = Date.now() - 9 * 60 * 1000;   // 9 分钟前（> 2 分钟旧闸，< 10 分钟新闸）
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0, '9 分钟就放行 = 闸比 tick 还窄，前台每小时会打好几次');
}));
t('静默读闸 = 10 分钟：快照落后，31 分钟前读过（已过 30 分钟兜底复读）→ 必须补读', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 8, 30), erpRes: { success: true, map: { a: { qty: 1 } }, updatedAt: ts(2026, 10, 30, 8, 30) } });
  page._stockLastSilentAt = Date.now() - 31 * 60 * 1000;  // 31 分钟前（> STOCK_RECHECK_MS 30 分钟）
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1, '超过兜底复读间隔还不读 = 状态条会一直停在旧时间');
}));
t('本整点已捕获：30 分钟兜底复读（31 分钟前读过）→ 仍要读一次校快照', () => at(2026, 10, 30, 9, 40, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 9, 0), erpRes: { success: true, map: { a: { qty: 1 } }, updatedAt: ts(2026, 10, 30, 9, 0) } });
  page._stockLastSilentAt = Date.now() - 31 * 60 * 1000;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 1, '半小时兜底复读没生效 = 整点后快照漂了也发现不了');
}));
t('本整点已捕获：20 分钟前读过（未到 30 分钟兜底）→ 不再读', () => at(2026, 10, 30, 9, 40, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 9, 0), erpRes: { success: true, map: { a: { qty: 1 } }, updatedAt: ts(2026, 10, 30, 9, 0) } });
  page._stockLastSilentAt = Date.now() - 20 * 60 * 1000;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ERP.calls, 0, '未到兜底间隔又去读 = 没省下读库次数');
}));
t('静默读闸不许写死数字（必须跟 STOCK_TICK_MS 走）+ 兜底复读跟 STOCK_RECHECK_MS 走', () => {
  // 只断源码形状：写死 60*1000 的那一版在线上就是每分钟一次读，且这里不会红。
  const src = fs.readFileSync(INDEX_JS, 'utf8');
  const gate = src.match(/\(Date\.now\(\) - this\._stockLastSilentAt\) < ([^)]+)\) return;/);
  assert.ok(gate, '找不到静默读闸');
  assert.ok(/STOCK_TICK_MS/.test(gate[1]), '闸写死了：' + gate[1] + '（应引用 STOCK_TICK_MS）');
  const tick = src.match(/const STOCK_TICK_MS = ([^;]+);/);
  assert.ok(tick && /10 \* 60 \* 1000/.test(tick[1]), 'tick 间隔被改动：' + (tick && tick[1]));
  const recheck = src.match(/\(Date\.now\(\) - this\._stockLastSilentAt\) >= ([A-Z_]+)/);
  assert.ok(recheck && /STOCK_RECHECK_MS/.test(recheck[1]), '兜底复读条件写死了或缺失：' + (recheck && recheck[1]));
  const rc = src.match(/const STOCK_RECHECK_MS = ([^;]+);/);
  assert.ok(rc && /30 \* 60 \* 1000/.test(rc[1]), '兜底复读间隔被改动：' + (rc && rc[1]));
});

// ────────────────────────────────────────────
// ④ 读回来的处理
// ────────────────────────────────────────────
console.log('\n④ 静默对齐读回来的处理');
t('快照没变 → 只更新时间文案，不重排列表', () => at(2026, 10, 30, 9, 3, async () => {
  const same = ts(2026, 10, 30, 8, 30);
  const page = makePage({ stockAt: same, erpRes: { success: true, map: { a: { qty: 9 } }, updatedAt: same } });
  page.data.stockMap = { old: 1 };
  const ok = await page.loadStock({ silent: true });
  assert.strictEqual(ok, true);
  assert.strictEqual(applyCount, 0, '快照没变还重排 = 列表会无端跳一下');
  assert.deepStrictEqual(page.data.stockMap, { old: 1 }, '快照没变不该覆盖现有库存');
  assert.strictEqual(page.data.stockAgeText, '33 分钟前');
}));
t('静默失败 → 不写红字、不动原有状态', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({
    stockOk: true, stockNote: '',
    erpRes: { success: false, errMsg: 'db error' }
  });
  const ok = await page.loadStock({ silent: true });
  assert.strictEqual(ok, false);
  assert.strictEqual(page.data.stockNote, '', '自动对齐失败不该在状态条上留红字');
  assert.strictEqual(page.data.stockOk, true, '不该把正常状态改成失败');
  assert.strictEqual(applyCount, 0);
}));
// ⚠️ 「必须重排一次」只在**排序口径是库存**（或开了只看有货）时成立。
//    默认排序下重排会让整张列表跳一下，用户能感觉到，所以实现改成就地回填（patchRenderedStock）。
//    两条都要测：该重排的必须重排，不该重排的不许重排。
t('拿到新快照 + 按库存排序 → 重排一次（否则顺序停在旧数量）', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({
    stockAt: ts(2026, 10, 30, 8, 30),
    erpRes: { success: true, map: { 'x': { qty: 12 } }, updatedAt: ts(2026, 10, 30, 9, 0) }
  });
  page.data.sortBy = 'stock';
  const ok = await page.loadStock({ silent: true });
  assert.strictEqual(ok, true);
  assert.strictEqual(page.data.stockAt, ts(2026, 10, 30, 9, 0));
  assert.strictEqual(page.data.stockAgeText, '3 分钟前');
  assert.strictEqual(page.data.stockMap.x, 12);
  assert.strictEqual(applyCount, 1, '库存变了必须重排一次（否则「按库存排」停在旧序）');
}));
t('拿到新快照 + 默认排序 → 只就地回填，不重排（列表不能跳）', () => at(2026, 10, 30, 9, 3, async () => {
  const page = makePage({
    stockAt: ts(2026, 10, 30, 8, 30),
    erpRes: { success: true, map: { 'x': { qty: 12 } }, updatedAt: ts(2026, 10, 30, 9, 0) }
  });
  page.data.sortBy = 'default';
  const ok = await page.loadStock({ silent: true });
  assert.strictEqual(ok, true);
  assert.strictEqual(page.data.stockMap.x, 12, '库存必须进 data');
  assert.strictEqual(applyCount, 0, '默认排序不该重排（重排 = 列表跳一下）');
}));
t('白天超 90 分钟没更新才标黄（夜里不标）', () => {
  at(2026, 10, 30, 11, 0, () => {
    const page = makePage();
    assert.strictEqual(page.stockIsStale(ts(2026, 10, 30, 10, 0)), false, '60 分钟前不该标黄');
    assert.strictEqual(page.stockIsStale(ts(2026, 10, 30, 9, 0)), true, '120 分钟前应该标黄');
  });
  at(2026, 10, 30, 22, 0, () => {
    const page = makePage();
    assert.strictEqual(page.stockIsStale(ts(2026, 10, 30, 15, 0)), false, '夜里不能拿橙色吓人');
  });
});

// ────────────────────────────────────────────
// ⑤ 源码守卫
// ────────────────────────────────────────────
console.log('\n⑤ 源码守卫（定时器的起停与界面绑定）');
t('onShow 里启动自动对齐', () => {
  // v1.5.91 起 onShow 只做「底栏动画优先 + 推迟一拍调 _afterShow」，加载主体（含
  // startStockAutoAlign）整体搬进 _afterShow —— 用户可见行为不变（进页即启动），判据跟随。
  // v1.5.136 单页面三栏：onShow 委托 _showTab(cur)（切栏时由 _switchTabCore 回调），
  // _showTab 仍是推迟一拍调 _afterShow，链路不变。
  const mShow = idxSrc.match(/onShow\(\)[\s\S]*?\n  \},/);
  assert.ok(mShow && /_showTab\(cur\)/.test(mShow[0]), 'onShow 没有衔接 _showTab（动画优先链路断了）');
  const mTab = idxSrc.match(/\n  _showTab\(key\) \{[\s\S]*?\n  \},/);
  assert.ok(mTab && /_afterShow\(\)/.test(mTab[0]), '_showTab 没有调 _afterShow');
  const m = idxSrc.match(/async _afterShow\(\) \{[\s\S]*?\n  \},/);
  assert.ok(m, '没找到 _afterShow');
  assert.ok(/startStockAutoAlign\(\)/.test(m[0]), '_afterShow 里没启动 = 页面停着时时间永远不动');
});
t('onHide / onUnload 里停掉（不当后台空转）', () => {
  // v1.5.136：产品栏离开统一走 _leaveIndex()（onHide 与内部切栏共用），onUnload 仍直接停
  const mHide = idxSrc.match(/onHide\(\) \{[\s\S]*?\n  \},/);
  assert.ok(mHide && /_leaveIndex\(\)/.test(mHide[0]), 'onHide 没有停定时器（未走 _leaveIndex）');
  const mLeave = idxSrc.match(/\n  _leaveIndex\(\) \{[\s\S]*?\n  \},/);
  assert.ok(mLeave && /stopStockAutoAlign\(\)/.test(mLeave[0]), '_leaveIndex 里没停定时器');
  const mUnload = idxSrc.match(/onUnload\(\) \{[\s\S]*?\n  \},/);
  assert.ok(mUnload && /stopStockAutoAlign\(\)/.test(mUnload[0]), 'onUnload 里没停定时器');
});
t('WXML 库存条只保留快照时间 + 刷新按钮（v1.5.88 起不再显示同步提醒副行）', () => {
  assert.ok(/stockAgeText/.test(wxmlSrc), 'WXML 没用上相对时间');
  assert.ok(/库存快照 \{\{stockAtText\}\}/.test(wxmlSrc), 'WXML 缺快照时间');
  assert.ok(/bindtap="refreshStock"/.test(wxmlSrc), 'WXML 缺刷新按钮');
  assert.ok(!/stockCronNote|showCronHelp|定时同步未运行/.test(wxmlSrc), '同步提醒副行应已移除');
});
t('WXSS 有相对时间与超时标黄样式', () => {
  assert.ok(/\.stock-bar-age\s*\{/.test(wxssSrc), '缺 .stock-bar-age 样式');
  assert.ok(/\.stock-bar-age\.is-stale\s*\{/.test(wxssSrc), '缺标黄样式');
});
t('时窗常量与云端触发器一致（8~19 点）', () => {
  assert.ok(/STOCK_SYNC_HOUR_FROM = 8/.test(idxSrc));
  assert.ok(/STOCK_SYNC_HOUR_TO = 19/.test(idxSrc));
});

// 🚨 2026-11-26 实测结论：`wechatidecli cloud functions deploy` **只传代码，不创建触发器**。
//    之前弹窗写着「重新部署一次 erpApi（config.json 里已声明该触发器）即可重建」——用户照做后
//    控制台触发器列表依然为空，等于把人送上死路。文案必须给出能照着点完的控制台路径与 Cron。
t('触发器恢复路径：必须指向控制台手动创建，且给得出可直接照抄的 Cron', () => {
  const a = idxSrc.indexOf('  showCronHelp() {');
  const b = idxSrc.indexOf('_stockCronPatch(cron', a);
  const blk = (a > -1 && b > a) ? idxSrc.slice(a, b) : '';
  assert.ok(blk, '没找到 showCronHelp 的完整文案');
  assert.ok(/定时触发器/.test(blk), '文案没指向「定时触发器」');
  assert.ok(/erpApi/.test(blk) && /stockAutoSync/.test(blk), '文案没写清函数名与触发器名');
  assert.ok(/0 0 8-19 \* \* \* \*/.test(blk), '文案没给出可直接照抄的 Cron 表达式');
  assert.ok(!/重新部署/.test(blk), '文案仍在说「重新部署能重建触发器」——CLI 部署只传代码，不会创建触发器');
});

t('erpApi/config.json 声明了 stockAutoSync，且时窗与前端常量一致', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'cloudfunctions/erpApi/config.json'), 'utf8'));
  const trg = (cfg.triggers || []).filter((x) => x.name === 'stockAutoSync')[0];
  assert.ok(trg, 'config.json 里没有 stockAutoSync 声明（控制台建完后应以它为准）');
  assert.strictEqual(trg.type, 'timer');
  const c = String(trg.config || '').trim().split(/\s+/);
  assert.strictEqual(c.length, 7, '微信云开发 Cron 是 7 段（秒 分 时 日 月 周 年），当前是 ' + c.length + ' 段');
  assert.ok(/8-19/.test(c[2]), '小时段应为 8-19（与 STOCK_SYNC_HOUR_FROM/TO 对齐），当前 ' + c[2]);
});

// ────────────────────────────────────────────
// ⑥ 按需自愈（v1.5.63）：定时器是单点，坏了必须还有第二条路
// ────────────────────────────────────────────
console.log('\n⑥ 定时器失效时由云端接手（按需自愈）');
const ERPSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/erpApi/index.js'), 'utf8');
const ENSURE_BLOCK = (function () {
  const a = ERPSrc.indexOf('async function ensureStockNow');
  const b = ERPSrc.indexOf('// 客户档案搜索', a);
  return (a > -1 && b > a) ? ERPSrc.slice(a, b) : '';
})();

t('A1 定时器没跑 + 快照过期 → 发起云端按需补刷（不再靠前端接力）', () => at(2026, 10, 30, 11, 0, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 9, 30) });   // 90 分钟没动
  page.data.stockCronBad = true;                                  // 且已确认定时器死了
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ENSURE.calls, 1, '定时器死了却没人接手 = 库存永远停在旧时间');
}));

t('A2 快照仍新鲜 → 不打扰云端（ERP 全量很贵，不能每次 tick 都跑）', () => at(2026, 10, 30, 11, 0, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 10, 45) });  // 15 分钟前
  page.data.stockCronBad = true;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ENSURE.calls, 0);
}));

t('A3 冷却期内不重复发起（服务端还有租约，客户端也别刷请求）', () => at(2026, 10, 30, 11, 0, async () => {
  const page = makePage({ stockAt: ts(2026, 10, 30, 9, 30) });
  page.data.stockCronBad = true;
  // 🚨 只测 tick 会假绿：tick 自己还有一道 30 分钟闸，冷却删掉也照样绿。
  //    这里直接连调两次方法，验证的是方法自身的冷却。
  await page.ensureStock();
  await new Promise((r) => setTimeout(r, 0));
  const first = ENSURE.calls;
  assert.strictEqual(first, 1, '第一次应该发出去');
  await page.ensureStock();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ENSURE.calls, first, '冷却期内不该再发一次');
}));

t('A4 非管理员不发起（全量同步要打十几次 ERP，不能用外人账号触发）', () => at(2026, 10, 30, 11, 0, async () => {
  const page = makePage({ isAdmin: false, stockAt: ts(2026, 10, 30, 8, 0) });
  page.data.stockCronBad = true;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ENSURE.calls, 0);
  // 🚨 只测 tick 是假绿：tick 自己开头就 return 了，方法内部那道闸根本没被覆盖。
  //    这里直接调方法，确保「别人绕过 tick 调用」也发不出去。
  await page.ensureStock();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ENSURE.calls, 0, 'ensureStock 自身缺少管理员校验');
}));

t('A10 冷启动读完快照就判一次（不等第一次 tick 的 60 秒）', () => {
  // 🚨 必须锚定「方法定义」：直接搜 startStockAutoAlign() 会先命中 onShow 里的
  //    this.startStockAutoAlign();，那段当然没有 ensureStock —— 判据当场假红。
  const m = idxSrc.match(/\n  startStockAutoAlign\(\) \{[\s\S]*?\n  \},/);
  assert.ok(m, '没找到 startStockAutoAlign');
  assert.ok(/ensureStock\(\)/.test(m[0]), '冷启动没立即判定时器状态：用户「打开就用」那一分钟看到的是旧库存');
});

t('A5 云端时区必须换算 UTC+8（云函数 getHours() 是 UTC，差 8 小时）', () => {
  assert.ok(ENSURE_BLOCK, '没找到 ensureStockNow —— 按需自愈被删了？');
  assert.ok(/bjHour\(now\)/.test(ENSURE_BLOCK), '白天判断没用 bjHour：云函数里 getHours() 拿到的是 UTC 小时');
  assert.ok(!/new Date\(\)\.getHours\(\)/.test(ENSURE_BLOCK), '在云函数里直接用 getHours() 判白天 = 整体偏 8 小时');
});

t('A9 从来没有快照（stockAt=0）也必须发起补刷', () => at(2026, 10, 30, 11, 0, async () => {
  const page = makePage({ stockAt: 0 });
  page.data.stockCronBad = true;
  page.tickStockAutoAlign();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(ENSURE.calls, 1, 'stockAt=0 既不「新鲜」也不「旧于阈值」，最容易被漏掉 —— 新环境会永远没库存');
}));

t('A6 先占租约再干活（多台设备同时打开只能有一轮）', () => {
  const iLease = ENSURE_BLOCK.indexOf("phase: 'running'");
  const iRun = ENSURE_BLOCK.indexOf('await autoStockSync');
  assert.ok(iLease > -1 && iRun > iLease, '租约必须在真正跑同步之前写入');
  assert.ok(/skipped: 'busy'/.test(ENSURE_BLOCK), '租约未过期时应直接返回 busy，不做任何 ERP 请求');
});

t('A7 失败要退避（同一故障别每 10 分钟打一次 ERP）', () => {
  assert.ok(/STOCK_ENSURE_RETRY_MS/.test(ENSURE_BLOCK) && /skipped: 'backoff'/.test(ENSURE_BLOCK),
    '缺失败退避：会每台设备每次打开都重跑一轮失败同步');
  assert.ok(/until: 0/.test(ENSURE_BLOCK), '跑完必须释放租约，否则 3 分钟内谁也不许再补');
});

t('A8 失败原因要落库并回传给界面（不能只说「没在跑」）', () => {
  assert.ok(/ok: false/.test(ENSURE_BLOCK) && /note: msg/.test(ENSURE_BLOCK), '失败没留原因');
  assert.ok(/ensure: ens \?/.test(ERPSrc), 'stockAll 没把 ensure 痕迹下发，界面无法区分「没跑」与「跑了失败」');
  assert.ok(/skipped: 'fresh'/.test(ENSURE_BLOCK), '缺「快照新鲜就直接返回」，会每次都跑全量');
  assert.ok(/skipped: 'night'/.test(ENSURE_BLOCK), '缺「夜里不跑」，凌晨会被打开小程序的人触发全量同步');
});

// ────────────────────────────────────────────
// ⑦ 定时同步「读任务文档」必须能容错（v1.5.66：每小时全失败的真凶）
// ────────────────────────────────────────────
// 2026-11-30 线上实录：状态条写着「后台自动同步 今天 10:00 失败：异常: document.get:fail doc…」，
// 快照停在 16 小时前。根因是 getJob 写成
//     try { return db.collection(JOB_COLL).doc(id).get().then(...) } catch { return null }
// try/catch 只接同步 throw，**捕不到被拒绝的 Promise**，于是 document.get 的拒绝一路冒到
// autoStockSync 最外层 —— 而 putJob 排在 getJob 之后，任务文档永远建不出来（自锁）：
// 越失败越没文档，越没文档越失败。
console.log('\n⑦ 定时同步读任务文档必须容错（反模式：try 里 return promise）');
// 剥掉注释后的源码：反模式判据必须只看真代码，注释里引用的示例不能算数
// （`[^:]` 是为了不把 URL 里的 // 当注释切掉）
const ERPSrcNoComment = ERPSrc
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const GETJOB_BLOCK = (function () {
  // 🚨 抽取要容忍 `function getJob` / `async function getJob` 两种形态：
  //    否则把修复回滚成旧写法时，判据只会报「没找到 getJob」（浅红），
  //    看起来变红了却根本没验证到「await 后 catch」这件事。
  const m = ERPSrc.match(/(?:async\s+)?function getJob\s*\(/);
  if (!m) return '';
  const a = m.index;
  const b = ERPSrc.indexOf('// 把任务日志追加到任务上', a);
  return (b > a) ? ERPSrc.slice(a, b) : ERPSrc.slice(a, a + 800);
})();
const AUTO_BLOCK = (function () {
  const a = ERPSrc.indexOf('async function autoStockSync');
  const b = ERPSrc.indexOf('// ── 按需自愈同步', a);
  return (a > -1 && b > a) ? ERPSrc.slice(a, b) : '';
})();

t('B1 getJob 必须 await 后再 catch（不能 try { return 一个 Promise }）', () => {
  assert.ok(GETJOB_BLOCK, '没找到 getJob');
  assert.ok(/await[\s\S]{0,80}\.get\(\)/.test(GETJOB_BLOCK),
    'getJob 没有 await 就 return 了 Promise —— doc().get() 的拒绝捕不到，定时同步会整轮挂掉');
  assert.ok(/catch[\s\S]{0,60}return null/.test(GETJOB_BLOCK) || /catch\s*\([^)]*\)\s*\{\s*return null/.test(GETJOB_BLOCK),
    'getJob 缺少「文档不存在 → 返回 null」的兜底');
  // 反模式本身：try 直接包住一个返回 Promise 的表达式，看着有 try 实际什么也拦不住。
  // 🚨 必须先剥注释再判：本次修复的注释里就写着这段反模式示例，直接搜源码会当场假红。
  assert.ok(!/try\s*\{\s*return\s+db\./.test(ERPSrcNoComment),
    'erpApi 里还有 `try { return db.… }` 的写法：异步拒绝不会被 try/catch 接住（本项目已踩过一次）');
});

t('B2 autoStockSync 每一步单独兜底，失败必须如实上报原因', () => {
  assert.ok(AUTO_BLOCK, '没找到 autoStockSync');
  // 🚨 判据要「贴着」jobStepStock 写：只找「之前有没有出现过 try {」是假绿 ——
  //    函数里别处只要有一个 try，把这一步的 try 删掉也照样命中。
  assert.ok(/try\s*\{\s*r = await jobStepStock\(/.test(AUTO_BLOCK),
    'jobStepStock 没有被 try 紧贴包住：一步炸掉整轮静默失败');
  assert.ok(/catch\s*\(e\)\s*\{[\s\S]{0,160}stepErr/.test(AUTO_BLOCK),
    'catch 里没记录失败原因（stepErr）');
  assert.ok(/stepErr/.test(AUTO_BLOCK), '失败原因没落到变量里，状态条只能显示「失败」两个字');
  assert.ok(/errMsg:\s*stepErr/.test(AUTO_BLOCK), '返回值没带 errMsg，前端拿不到原因');
  assert.ok(/success:\s*!stepErr/.test(AUTO_BLOCK), '出错却仍返回 success:true —— 界面会把「失败」显示成「成功」');
});

t('B3 状态条上的失败原因必须先过 humanError（禁止把云端原文直接贴出来）', () => {
  // 之前是 String(cron.note).slice(0,24) → 界面直接出现「异常: document.get:fail doc」
  assert.ok(!/String\(\(cron && cron\.note\) \|\| ''\)\.slice/.test(idxSrc),
    '状态条仍把云端原始 note 直接切片显示：用户看到的是 document.get:fail 这种英文原文');
  assert.ok(/humanError\(String\(\(cron && cron\.note\)/.test(idxSrc),
    '失败原因没走 humanError 翻译');
  assert.ok(/humanError\(String\(ens\.note/.test(idxSrc), '按需补刷的失败原因也没翻译');
});

t('B4 humanError 认得「单条文档不存在」这类库报错', () => {
  const errtxt = fs.readFileSync(path.join(ROOT, 'miniprogram/utils/errtext.js'), 'utf8');
  assert.ok(/document\\\.get:fail/.test(errtxt), 'errtext 里没有 document.get:fail 的映射规则');
  assert.ok(/\^异常\[:：\]/.test(errtxt) || /异常\[:：\]\\s\*/.test(errtxt),
    'errtext 没剥掉「异常：」前缀，界面上会留着这个没信息量的标签');
});

t('B1b 运行期验证：文档不存在时 getJob 必须返回 null（而不是把拒绝抛给调用方）', async () => {
  // 光有静态断言不够 —— 这段代码的 bug 恰恰是「看起来有 try」。
  // 直接把真实源码摘出来，喂一个「doc().get() 必然拒绝」的假库跑一遍。
  assert.ok(GETJOB_BLOCK, '没找到 getJob');
  const mkDb = (impl) => ({ collection: () => ({ doc: () => ({ get: impl }) }) });
  const load = (db) => new Function('db', 'JOB_COLL', GETJOB_BLOCK + '\n return getJob;')(db, 'erpJobs');

  const bad = load(mkDb(() => Promise.reject(new Error('document.get:fail document does not exist'))));
  let out;
  try { out = await bad('stock_auto'); }
  catch (e) { throw new Error('文档不存在时 getJob 抛错了（拒绝没被 catch 住）：' + e.message); }
  assert.strictEqual(out, null, '文档不存在应视为「没有任务」，返回 null');

  const good = load(mkDb(() => Promise.resolve({ data: { state: 'running', updatedAt: 1 } })));
  const job = await good('stock_auto');
  assert.ok(job && job.state === 'running', '正常读到任务时必须原样返回文档体');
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
