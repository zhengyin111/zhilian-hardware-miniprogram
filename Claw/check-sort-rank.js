// check-sort-rank.js —— v1.5.42「常用/常搜排序真正生效」守门。
//
// 背景：用户反馈「后台排序设成常用优先，但排序毫无变化」。
// 根因分三层，本脚本把每一层的「行为」钉死，挡住静默退化：
//   ① 开单不喂热度：createOrder 成功后必须把商品 id 上报为「常用(used)」，
//      否则 productRank 永远空 → 排序看着像没生效（已修：order.js）。
//   ② 历史订单没回填：productRank 新增 backfill 动作（仅管理员），
//      扫 orders 把「商品出现次数」累加到 used，让排序立刻有数据（已修：productRank）。
//   ③ 冷启动兜底缺失：首页 loadSortData 在 getRank 榜单回来后，
//      必须对 search/used 口径主动重排一次，否则首次进页面榜单未达时全当 0（已修：index.js）。
//
// 覆盖：
//   A. backfill 动作（productRank，源码切片断言）：存在 / 仅管理员 / 写回 used / 游标续跑(orderBy+where) /
//      同单去重 / 批大小常量 BATCH / 并发写回 / 隐私（聚合不带入 openid）
//   B. createOrder 喂 used（order.js，真跑服务层）：成功即记 / 失败不记 / 数组兼容 /
//      空 items 不崩 / 无 productId 项被过滤
//   C. 冷启动兜底（index.js，源码切片断言）：getRank(false).then 内对 search/used 调 applyFilter
const Module = require('module');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const RANK_CF = path.join(ROOT, 'cloudfunctions/productRank/index.js');
const ORDER_SVC = path.join(ROOT, 'miniprogram/pages/order/services/order.js');
const INDEX_JS = path.join(ROOT, 'miniprogram/pages/index/index.js');

const rankSrc = fs.readFileSync(RANK_CF, 'utf8');
const idxSrc = fs.readFileSync(INDEX_JS, 'utf8');

let pass = 0, fail = 0;
function ok(name) { pass++; console.log('  ✓ ' + name); }
function bad(name, why) { fail++; console.log('  ✗ ' + name + ' → ' + why); }
let chain = Promise.resolve();
function sec(s) { chain = chain.then(function () { console.log(s); }); }
function t(name, fn) {
  chain = chain.then(function () {
    try { return Promise.resolve(fn()).then(function () { ok(name); }, function (e) { bad(name, e && e.message); }); }
    catch (e) { bad(name, e.message); }
  });
}

// 从 a 标记到 b 标记切一段源码（含 a、不含 b）
function sliceBetween(src, a, b) {
  const i = src.indexOf(a);
  if (i < 0) return '';
  const j = src.indexOf(b, i + a.length);
  return j < 0 ? src.slice(i) : src.slice(i, j);
}
// 按函数/方法标记取函数体（含其后第一个 { 起的完整配对 {}）
function extractFn(src, marker) {
  const i = src.indexOf(marker);
  if (i < 0) return '';
  let depth = 0, started = false, out = '';
  for (let k = i; k < src.length; k++) {
    const c = src[k];
    if (c === '{') { depth++; started = true; }
    out += c;
    if (c === '}') { depth--; if (started && depth === 0) break; }
  }
  return out;
}
// 取某 marker 之后的箭头/函数回调体（从紧跟的第一个 { 起配对）。
// 用于精确钉住「getRank(false).then(...) 的回调内部」，避免函数后面别处的 applyFilter 造成假绿。
function extractCallback(src, marker) {
  const i = src.indexOf(marker);
  if (i < 0) return '';
  const open = src.indexOf('{', i);
  if (open < 0) return '';
  let depth = 0, started = false, out = '';
  for (let k = open; k < src.length; k++) {
    const c = src[k];
    if (c === '{') { depth++; started = true; }
    out += c;
    if (c === '}') { depth--; if (started && depth === 0) break; }
  }
  return out;
}

sec('v1.5.42 排序生效守门\n');

// ────────────────────────────────────────────
sec('\nA. productRank · backfill 动作（历史订单回填常用计数）');
const bf = sliceBetween(rankSrc, "if (action === 'backfill')", "return { success: false, errMsg: '未知操作' };");
t('backfill 动作存在', () => {
  assert.ok(bf.length > 0, 'productRank 里找不到 if (action === \'backfill\') 分支');
});
t('仅管理员可跑：非管理员返回「无权限（仅管理员）」', () => {
  assert.ok(/if\s*\(\s*!admin\s*\)\s*return/.test(bf), '缺少 !admin 的早退判定');
  assert.ok(/无权限（仅管理员）/.test(bf), '非管理员未返回无权限提示');
  assert.ok(/isAdminOpenid/.test(bf), '缺少管理员身份判定 isAdminOpenid');
});
t('写回 used 字段（_.inc 累加，不覆盖历史计数）', () => {
  assert.ok(/used:\s*_\.inc/.test(bf), 'backfill 没有把计数累加到 used 字段');
});
t('扫描 orders 用游标续跑（orderBy(_id,asc)+where(_id,>sinceId)，不再 skip 深翻页）', () => {
  assert.ok(/orderBy\('_id',\s*'asc'\)/.test(bf), '分页扫描没有 orderBy(_id)');
  assert.ok(/where\(\{\s*_id:\s*_\.gt\(sinceId/.test(bf), '没有用 where({_id:_.gt(sinceId)}) 游标续跑（本 SDK 不支持字符串 > 简写）');
  assert.ok(/limit\(/.test(bf), '分页缺少 limit');
  assert.ok(!/skip\(/.test(bf), '仍用 skip 深翻页 —— 深翻页会超时且可能漏单/重复');
});
t('同一订单内同一商品只计一次（seen 去重）', () => {
  assert.ok(/seen\[pid\]/.test(bf), '同一单同商品会被重复计数 —— 会虚高排序权重');
});
t('每轮批大小常量 BATCH=100 存在（单次调用 < 3 秒）', () => {
  assert.ok(/BATCH\s*=\s*100/.test(bf), '缺少 BATCH=100');
});
t('命中商品并发写回（Promise.all），避免串行数百次 DB 往返超时', () => {
  // 🚨 这是 3 秒超时的真正根因修复：旧版 for 循环串行 await 写回，上百商品时跑不完。
  assert.ok(/Promise\.all\(/.test(bf), 'backfill 写回没有并发化（Promise.all）');
  assert.ok(/writePid/.test(bf), '缺少按 pid 的写回函数 writePid');
});
t('update 静默 0 行必须主动 set 建档（stats.updated 检查，不能只靠 catch）', () => {
  // 🚨 根因（2026-11-04）：本 SDK doc().update() 对不存在的文档**不抛错**，
  //    静默返回 stats.updated:0 → 只在 catch 里兜 set 的话，新 pid 文档永远建不出来，
  //    backfill/report 返回 success 但库里一条没有。必须显式检查 updated===0 后 set。
  assert.ok(/stats\.updated/.test(bf), 'backfill 写回没有检查 stats.updated（新 pid 会被静默丢失）');
  assert.ok(/updated.*>\s*0|Number\(.*updated\)/.test(bf), 'updated===0 时没有走 set 建档兜底');
});
t('隐私红线：backfill 聚合段只攒 pid，绝不把 openid 写进 used', () => {
  // 只审聚合+写回段（const agg 之后），OPENID 在前面已被排除，避免误伤 isAdminOpenid 鉴权
  const aggSeg = sliceBetween(bf, 'const agg = {}', 'return {');
  assert.ok(aggSeg.length > 0, '取不到 backfill 的聚合段');
  assert.ok(!/openid/i.test(aggSeg), '聚合段混进了 openid —— 用户身份不得进热度榜');
});

// ────────────────────────────────────────────
sec('\nB. createOrder 成功后喂「常用」计数（order.js 真跑服务层）');
let createOrder = null;
const calls = { mark: [], flush: [], nextRes: { success: true } };
chain = chain.then(function () {
  const orig = Module._load;
  Module._load = function (request) {
    if (request.indexOf('utils/cloud') >= 0) {
      return { callFunction: async function (name, payload) { return calls.nextRes; } };
    }
    if (request.indexOf('services/rank') >= 0) {
      return {
        mark: function (ids, type) { calls.mark.push({ ids: ids, type: type }); },
        flushNow: function () { calls.flush.push(1); },
        getRank: async function () { return {}; },
        getLocal: function () { return {}; },
        subscribe: function () { return function () {}; },
        bumpLocal: function () {}
      };
    }
    return orig.apply(this, arguments);
  };
  delete require.cache[require.resolve(ORDER_SVC)];
  try { createOrder = require(ORDER_SVC).createOrder; }
  finally { Module._load = orig; }
  if (typeof createOrder !== 'function') throw new Error('取不到 createOrder');
  return null;
});
t('下单成功 → 对每个商品 mark(used) 且 flushNow 立即上报', () => {
  calls.nextRes = { success: true }; calls.mark = []; calls.flush = [];
  return createOrder({ items: [{ productId: 'P1' }, { productId: 'P2' }] }).then(function () {
    assert.strictEqual(calls.mark.length, 1, 'mark 应调用一次，实际 ' + calls.mark.length);
    assert.strictEqual(calls.mark[0].type, 'used', 'mark 类型应为 used，实际 ' + calls.mark[0].type);
    assert.deepStrictEqual(calls.mark[0].ids, ['P1', 'P2'], 'ids 应为 P1,P2');
    assert.strictEqual(calls.flush.length, 1, 'flushNow 应调用一次');
  });
});
t('下单失败（被 ERP / 库存拦截）→ 不计常用，防止刷单污染榜单', () => {
  calls.nextRes = { success: false, errMsg: '库存不足' }; calls.mark = []; calls.flush = [];
  return createOrder({ items: [{ productId: 'P1' }] }).then(function () {
    assert.strictEqual(calls.mark.length, 0, '失败的单不应记常用');
    assert.strictEqual(calls.flush.length, 0, '失败的单不应触发上报');
  });
});
t('兼容数组入参 createOrder([...]) 等同 { items: [...] }', () => {
  calls.nextRes = { success: true }; calls.mark = [];
  return createOrder([{ productId: 'P9' }]).then(function () {
    assert.strictEqual(calls.mark.length, 1, '数组入参未被兼容');
    assert.deepStrictEqual(calls.mark[0].ids, ['P9'], '数组入参的 ids 解析错误');
  });
});
t('空 items → 不调 mark，不崩', () => {
  calls.nextRes = { success: true }; calls.mark = [];
  return createOrder({ items: [] }).then(function () {
    assert.strictEqual(calls.mark.length, 0, '空 items 不应 mark');
  });
});
t('item 无 productId 项被过滤，不污染 ids', () => {
  calls.nextRes = { success: true }; calls.mark = [];
  return createOrder({ items: [{ productId: 'P1' }, { model: '无id项' }] }).then(function () {
    assert.deepStrictEqual(calls.mark[0].ids, ['P1'], '无 productId 的项混进了 ids');
  });
});

// ────────────────────────────────────────────
sec('\nC. 首页冷启动兜底（榜单到达后主动重排）');
const loadSort = extractFn(idxSrc, 'async loadSortData');
t('loadSortData 存在', () => {
  assert.ok(loadSort.length > 0, '首页找不到 async loadSortData() 方法');
});
t('getRank(false) 回来后，对 search/used 口径主动 applyFilter 一次', () => {
  assert.ok(/getRank\(\s*false\s*\)/.test(loadSort), 'loadSortData 里没有 getRank(false) 调用');
  // 🚨 精确钉住 getRank 兜底回调体内部，避免「函数后面别处还有 applyFilter」造成假绿
  // （subscribe 回调里也有 applyFilter，且 loadSortData 后续还可能调 applyFilter）
  const gcb = extractCallback(loadSort, 'getRank(false).then(');
  assert.ok(gcb.length > 0, '取不到 getRank(false).then 的回调体');
  assert.ok(/applyFilter\(\)/.test(gcb),
    'getRank 兜底回调里没有 applyFilter —— 首装首访时榜单未达会被当 0，排序「没效果」');
  assert.ok(/sb\s*===\s*'search'\s*\|\|\s*sb\s*===\s*'used'/.test(gcb),
    '兜底回调没有限定 search/used 口径（会误重排置顶/default 口径）');
});

chain.then(function () {
  console.log('\n───────────────────────');
  console.log(fail === 0
    ? `${pass} 断言：${pass} 通过 / 0 失败`
    : `${pass + fail} 断言：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
});
