// check-sort-filter.js —— v1.3.53「品牌+搜索联动 / 类别拖动排序 / 产品置顶 / 常搜常用排序」守门。
//
// 这四条链路有个共同特点：它们全都**只影响「看到什么、按什么顺序看到」**，
// 一旦退化不会报错、只会「看起来没生效」——用户只会说「排序没用」，
// 根本查不出代码。所以必须用断言把行为钉死。
//
// 覆盖：
//  ① 品牌筛选必须与关键字**同时**生效（旧代码 `if (!kw && bf.length)` 是本条的核心回归点）
//  ② 排序只重排、**绝不滤掉**商品（热度为 0 的也要在列表里）
//  ③ 排序必须稳定（热度相同的保持原相对顺序，不能让货架每点一次就乱跳）
//  ④ 库存排序里「没取到库存」必须排最后，不能当 0 混进缺货里
//  ⑤ 类别 ord：已排序的按 ord 升序在前，未配置的保持原相对顺序在后（不依赖引擎稳定性）
//  ⑥ 置顶排序：未置顶的不会被插到置顶前面
//  ⑦ 云端批量上限与回读校验（防止「以为保存成功」）
//  ⑧ 隐私红线：热度上报只带商品 id，绝不带 openid / 搜索词
const Module = require('module');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const INDEX_JS = path.join(ROOT, 'miniprogram/pages/index/index.js');
const PROD_JS = path.join(ROOT, 'miniprogram/pages/admin/products/products.js');
const PIN_CF = path.join(ROOT, 'cloudfunctions/productPin/index.js');
const RANK_CF = path.join(ROOT, 'cloudfunctions/productRank/index.js');
const CAT_CF = path.join(ROOT, 'cloudfunctions/categoryMeta/index.js');
const RANK_SVC = path.join(ROOT, 'miniprogram/services/rank.js');
const CART = path.join(ROOT, 'miniprogram/utils/cart.js');

const idxSrc = fs.readFileSync(INDEX_JS, 'utf8');
const prodSrc = fs.readFileSync(PROD_JS, 'utf8');
const pinSrc = fs.readFileSync(PIN_CF, 'utf8');
const rankSrc = fs.readFileSync(RANK_CF, 'utf8');
const catSrc = fs.readFileSync(CAT_CF, 'utf8');
const rankSvcSrc = fs.readFileSync(RANK_SVC, 'utf8');
const cartSrc = fs.readFileSync(CART, 'utf8');

let pass = 0, fail = 0;
function ok(name) { pass++; console.log('  ✓ ' + name); }
function bad(name, why) { fail++; console.log('  ✗ ' + name + ' → ' + why); }
// 顺序执行 + 等异步断言跑完再汇总（否则 .then 里的断言在 process.exit 之后才排到 = 永远绿）
let chain = Promise.resolve();
// 段落标题也进队列：断言改成异步顺序执行后，标题若直接打印会全部挤在最前面，
// 报告就失去了「按组读数」的作用。
function sec(s) { chain = chain.then(function () { console.log(s); }); }
function t(name, fn) {
  chain = chain.then(function () {
    try { return Promise.resolve(fn()).then(function () { ok(name); }, function (e) { bad(name, e && e.message); }); }
    catch (e) { bad(name, e.message); }
  });
}

sec('v1.3.53 排序与筛选守门\n');

// 先把首页里的三个纯函数抽出来跑真断言（const 不会被函数声明提升，
// 所以必须在断言开始前就完成求值）。
const _pure = evalPureFns(idxSrc);
function sortList(a, b, c) { return _pure.sortList(a, b, c); }
function sortCatsByOrd(a) { return _pure.sortCatsByOrd(a); }
function applyPin(a, b) { return _pure.applyPin(a, b); }

// ────────────────────────────────────────────
sec('① 品牌筛选与关键字必须同时生效（核心回归点）');
// 用 mock 跑真实 applyFilter，而不是只 grep —— grep 挡不住「改个变量名又绕回去」。
t('选了品牌 + 输入关键字 → 结果仍限定在该品牌内', () => {
  const mock = mockIndexPage({ products: sampleProducts(), cloudCats: [] });
  const page = mock.page;
  page.setData({ brandFilters: ['锐捷'], keyword: '交换机' });
  return page.applyFilter().then(() => {
    const list = page.renderList || [];
    assert.ok(list.length > 0, '应有命中结果，实际 0 条');
    const brands = new Set(list.map((p) => p.brand));
    assert.strictEqual(brands.size, 1, '结果里混进了多个品牌：' + [...brands].join('、'));
    assert.ok(brands.has('锐捷'), '结果品牌不是锐捷');
  });
});
t('多选两个品牌 + 关键字 → 两个品牌都在，且仍无第三方品牌', () => {
  const mock = mockIndexPage({ products: sampleProducts(), cloudCats: [] });
  const page = mock.page;
  page.setData({ brandFilters: ['锐捷', '胜为'], keyword: '网' });
  return page.applyFilter().then(() => {
    const list = page.renderList || [];
    assert.ok(list.length > 0, '应有命中结果');
    list.forEach((p) => {
      assert.ok(p.brand === '锐捷' || p.brand === '胜为', '混进了未选品牌：' + p.brand);
    });
  });
});
t('源码里不得再出现「有关键字就跳过品牌」的旧写法', () => {
  // 🚨 先剥掉注释再匹配：注释里为了说明历史 bug 会原样引用 `if (!kw && bf.length)`，
  //    直接对全文 grep 会永远为真，守门一装上就是红的 —— 这种假警报比没有守门更糟。
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const old = /if\s*\(\s*!kw\s*&&\s*bf\.length\s*\)/;
  assert.ok(!old.test(strip(idxSrc)), '旧写法又回来了 —— 搜索时品牌筛选会被整段跳过');
  assert.ok(!old.test(strip(prodSrc)), '管理页也存在同样的旧写法');
});

// ────────────────────────────────────────────
sec('\n② 排序只重排，绝不滤掉商品');
const prods = [
  { id: 'a', model: 'A', brand: '锐捷', categoryId: 'c1' },
  { id: 'b', model: 'B', brand: '锐捷', categoryId: 'c1' },
  { id: 'c', model: 'C', brand: '胜为', categoryId: 'c2' }
];
t('按「常搜」排序后，条数与内容集合完全不变（一个都不能少）', () => {
  const ctx = { rank: { a: { search: 5 }, b: { search: 0 } } };
  const out = sortList(prods, 'search', ctx);
  assert.strictEqual(out.length, prods.length, '条数变了');
  assert.deepStrictEqual(out.map((p) => p.id).sort(), ['a', 'b', 'c'], '商品集合变了');
});
t('热度为 0 的商品不会被排到「看不见」的位置（仍在结果里）', () => {
  const ctx = { rank: { a: { search: 9 } } };
  const out = sortList(prods, 'search', ctx);
  assert.ok(out.some((p) => p.id === 'b'), '零热度的 b 消失了');
  assert.ok(out.some((p) => p.id === 'c'), '零热度的 c 消失了');
});
t('rank 里完全缺失的 id 不会让排序崩掉（NaN 防护）', () => {
  // Number(undefined)=NaN，NaN 参与比较恒为 false —— 这里必须显式兜成 0
  const ctx = { rank: { a: { search: 3 }, b: {}, c: { search: 'x' } } };
  const out = sortList(prods, 'search', ctx);
  assert.strictEqual(out.length, 3, '长度不对');
  assert.strictEqual(out[0].id, 'a', '热度 3 的 a 应排第一，实际 ' + out[0].id);
});
t('同热度时保持原有相对顺序（稳定排序，不依赖引擎假设）', () => {
  const ctx = { rank: { a: { search: 2 }, b: { search: 2 }, c: { search: 1 } } };
  const out = sortList(prods, 'search', ctx);
  assert.deepStrictEqual(out.map((p) => p.id), ['a', 'b', 'c'],
    '同热度顺序被引擎的排序实现决定了，实际 ' + out.map((p) => p.id).join(','));
});
t('反复排序 3 次结果一致（不能让货架每次点都乱跳）', () => {
  const ctx = { rank: { a: { search: 4 }, b: { search: 4 } } };
  const r1 = sortList(prods, 'used', ctx).map((p) => p.id).join(',');
  const r2 = sortList(sortList(prods, 'used', ctx), 'used', ctx).map((p) => p.id).join(',');
  const r3 = sortList(sortList(sortList(prods, 'used', ctx), 'used', ctx), 'used', ctx).map((p) => p.id).join(',');
  assert.strictEqual(r1, r2, '二次排序结果不同');
  assert.strictEqual(r2, r3, '三次排序结果不同');
});

// ────────────────────────────────────────────
sec('\n③ 库存排序口径');
t('按库存排序：有库存的在前，降序', () => {
  const ctx = { stockMap: { a: 5, b: 30, c: 0 } };
  const out = sortList(prods, 'stock', ctx);
  assert.deepStrictEqual(out.map((p) => p.id), ['b', 'a', 'c'], '实际 ' + out.map((p) => p.id).join(','));
});
t('没取到库存的商品排最后，而不是当 0 混在缺货里', () => {
  // a 明确缺货(0)、b/c 完全没有库存数据。
  // 期望：有数据的 a 在前（哪怕是 0），无数据的 b、c 在后 —— 关键在于
  // 「没有库存数据」绝不能被当成 0 和「真的缺货」混为一谈（那会让老板分不清
  // 「这款卖完了」和「这台货库存还没同步」）。
  const ctx = { stockMap: { a: 0 } };
  const out = sortList(prods, 'stock', ctx);
  assert.strictEqual(out[0].id, 'a', '唯一有库存数据的 a 应排第一');
  assert.deepStrictEqual(out.slice(1).map((p) => p.id), ['b', 'c'],
    '无库存数据的应整体排在有数据之后，且两者之间保持原序');
});
t('sortBy 为空 / default 时原样返回（不改变任何顺序）', () => {
  assert.deepStrictEqual(sortList(prods, 'default', {}).map((p) => p.id), ['a', 'b', 'c']);
  assert.deepStrictEqual(sortList(prods, '', {}).map((p) => p.id), ['a', 'b', 'c']);
  assert.deepStrictEqual(sortList(prods, null, {}).map((p) => p.id), ['a', 'b', 'c']);
});

// ────────────────────────────────────────────
sec('\n④ 类别 ord 排序（管理页与首页同一套规则）');
t('已配 ord 的按升序在前', () => {
  const list = [
    { id: 'x', ord: 3 }, { id: 'y', ord: 1 }, { id: 'z', ord: 2 }
  ];
  assert.deepStrictEqual(sortCatsByOrd(list).map((c) => c.id), ['y', 'z', 'x']);
});
t('未配 ord 的保持原相对顺序**跟在后面**（不交给引擎决定）', () => {
  const list = [
    { id: 'u1' }, { id: 's1', ord: 2 }, { id: 'u2' }, { id: 's2', ord: 1 }
  ];
  assert.deepStrictEqual(sortCatsByOrd(list).map((c) => c.id), ['s2', 's1', 'u1', 'u2'],
    '实际 ' + sortCatsByOrd(list).map((c) => c.id).join(','));
});
t('ord 全为 0（老数据）时顺序与输入完全一致', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepStrictEqual(sortCatsByOrd(list).map((c) => c.id), ['a', 'b', 'c']);
});
t('ord 相同则按原顺序（不会因同值而乱序）', () => {
  const list = [{ id: 'a', ord: 1 }, { id: 'b', ord: 1 }, { id: 'c', ord: 1 }];
  assert.deepStrictEqual(sortCatsByOrd(list).map((c) => c.id), ['a', 'b', 'c']);
});
t('管理页与首页的 ord 排序实现是同一份规则（防止两边算法漂移）', () => {
  const idxFn = extractFn(idxSrc, 'function sortCatsByOrd');
  const prodFn = extractFn(prodSrc, 'function sortCatsByOrd');
  assert.ok(idxFn && prodFn, '有一侧缺少 sortCatsByOrd');
  const normalize = (s) => s.replace(/\s+/g, '');
  assert.strictEqual(normalize(idxFn), normalize(prodFn),
    '首页与管理页的 sortCatsByOrd 不一致 —— 同一条类别会在两个页面排成不同顺序');
});

// ────────────────────────────────────────────
sec('\n⑤ 置顶排序');
t('置顶商品按 pinOrder 升序排在最前', () => {
  const pinMap = { b: 2, c: 1 };
  const out = applyPin(prods, pinMap);
  assert.deepStrictEqual(out.map((p) => p.id), ['c', 'b', 'a'], '实际 ' + out.map((p) => p.id).join(','));
});
t('未置顶的绝不会被插到置顶前面', () => {
  const pinMap = { c: 1 };
  const out = applyPin(prods, pinMap);
  assert.strictEqual(out[0].id, 'c', '置顶的 c 应在第一位');
  assert.deepStrictEqual(out.slice(1).map((p) => p.id), ['a', 'b'], '其余顺序被打乱了');
});
t('pinMap 为空（没人置顶）时完全不动顺序', () => {
  assert.deepStrictEqual(applyPin(prods, {}).map((p) => p.id), ['a', 'b', 'c']);
  assert.deepStrictEqual(applyPin(prods, null).map((p) => p.id), ['a', 'b', 'c']);
});
t('pinOrder 为 0 / NaN 的按未置顶处理，不会插到最前', () => {
  const out = applyPin([{ id: 'p1', pinned: 1, pinOrder: 0 }, { id: 'p2', pinned: 1, pinOrder: 5 }], { p1: 0, p2: 5 });
  assert.strictEqual(out[0].id, 'p2', 'pinOrder=0 的不应排在 pinOrder=5 的前面');
});
t('getProducts 必须下发 pinned/pinOrder（否则前端永远排不出置顶）', () => {
  const getProducts = fs.readFileSync(path.join(ROOT, 'cloudfunctions/getProducts/index.js'), 'utf8');
  assert.ok(/pinned:/.test(getProducts), 'getProducts 未下发 pinned 字段');
  assert.ok(/pinOrder:/.test(getProducts), 'getProducts 未下发 pinOrder 字段');
});

// ────────────────────────────────────────────
sec('\n⑥ 云端批量上限与回读校验');
t('productPin 单批上限 50（超过必须让前端分片，不能静默截断）', () => {
  assert.ok(/MAX_BATCH\s*=\s*50/.test(pinSrc), 'MAX_BATCH 不是 50');
  assert.ok(/单次最多/.test(pinSrc), '缺少超量提示');
});
t('productPin 必须回读校验（doc().update 静默 0 行会假报成功）', () => {
  assert.ok(/verified/.test(pinSrc), '缺少回读校验字段 verified');
  assert.ok(/回读/.test(pinSrc), '缺少回读校验说明');
});
t('productRank 单批上限 30，与前端分片一致', () => {
  assert.ok(/MAX_REPORT\s*=\s*30/.test(rankSrc), '云端 MAX_REPORT 不是 30');
  assert.ok(/REPORT_MAX\s*=\s*30/.test(rankSvcSrc), '前端 REPORT_MAX 与云端不一致');
});
t('categoryMeta 单次上限 9999（ord 上限）', () => {
  assert.ok(/9999/.test(catSrc), 'ord 未做上限钳位');
});

// ────────────────────────────────────────────
sec('\n⑦ 隐私与写入安全红线');
t('热度上报绝不带 openid / 昵称 / 手机号', () => {
  // 只审「写库前的数据构造段」：productRank 的 reset 分支里本就有 isAdminOpenid（那是鉴权，
  // 必须留着），拿全文 grep openid 会把正确的鉴权代码也判成泄露。
  const upTo = rankSrc.indexOf('const want = {}');
  const build = rankSrc.slice(upTo, rankSrc.indexOf('const list = Object.keys(want)'));
  assert.ok(!/openid/i.test(build), '构造上报数据时混进了 openid');
  assert.ok(!/nickname|phone|mobile|searchWord|keyword/i.test(build),
    '构造上报数据时混进了用户身份字段或搜索词');
});
t('前端 search 埋点只上报商品 id，不上报搜索词', () => {
  const seg = extractFn(idxSrc, '  reportSearchHit() {');
  assert.ok(seg, '未找到 reportSearchHit');
  assert.ok(/rank\.mark\(ids, 'search'\)/.test(seg), 'reportSearchHit 没有按 search 上报');
  assert.ok(!/rank\.mark\([^)]*keyword/i.test(seg), '把搜索词一起上报了 —— 搜索词不得出小程序');
});
t('热度上限防护（防止单个 id 被刷爆绑架排序）', () => {
  assert.ok(/MAX_COUNT/.test(rankSrc), '缺少计数上限');
  assert.ok(/100000/.test(rankSrc), '计数上限不是 100000');
});
t('productPin 只改排序字段，绝不碰价格与库存', () => {
  const seg = extractFn(pinSrc, 'const col = db.collection(\'products\')');
  const upd = seg.slice(seg.indexOf('await col.doc'));
  assert.ok(/pinned/.test(upd) && /pinOrder/.test(upd), '更新语句里缺少排序字段');
  assert.ok(!/retailPrice|wholesalePrice|dealerPrice|stock/i.test(upd),
    '置顶函数碰到了价格/库存字段 —— 这条通道只允许改排序');
});
t('加购埋点收口在 saveCart（一处埋点覆盖所有加购入口）', () => {
  assert.ok(/rank\.mark\(ids, 'used'\)/.test(cartSrc), 'saveCart 里没有 used 埋点');
  assert.ok(/total > \(lastCartTotal \|\| 0\)/.test(cartSrc),
    '没有区分「加购」与「减购」—— 删掉商品也会被算成常用');
});
t('getProducts / 排序不得越权写库（首页只读）', () => {
  assert.ok(!/\.update\(|\.set\(|\.remove\(/.test(idxSrc), '首页出现了写库调用');
});

// ══ v1.6.26：搜索命中后 型号命中优先、参数命中靠后 ══
sec('v1.6.26 搜索命中优先级（型号 > 其他字段 > 参数）\n');
t('search.js 提供 matchPriority / sortByMatchPriority', () => {
  const s = require('fs').readFileSync(path.join(ROOT, 'miniprogram/utils/search.js'), 'utf8');
  assert.ok(/function matchPriority/.test(s), '缺 matchPriority');
  assert.ok(/function sortByMatchPriority/.test(s), '缺 sortByMatchPriority');
  assert.ok(/matchPriority/.test(s.split('module.exports')[1] || ''), '未导出 matchPriority');
  assert.ok(/sortByMatchPriority/.test(s.split('module.exports')[1] || ''), '未导出 sortByMatchPriority');
});
t('首页搜索按匹配度排序（v1.6.88 走 pageSorted/topFromMemo，同一评分口径）', () => {
  assert.ok(/pageSorted\(/.test(idxSrc) && /topFromMemo\(/.test(idxSrc), '首页没有接入匹配度排序');
  assert.ok(/require\('..\/..\/utils\/search'\)/.test(idxSrc) && /sortByMatchPriority/.test(idxSrc.split('\n')[8] || ''), '首页未从 utils/search 引入 search 模块');
});
t('v1.6.27 乱序/模糊匹配：中文、数字、英文词元顺序打乱也能命中', () => {
  const { fuzzyMatch } = require(path.join(ROOT, 'miniprogram/utils/search.js'));
  assert.ok(fuzzyMatch('家用无线路由器', '由路器'), '中文乱序未命中');
  assert.ok(fuzzyMatch('8口千兆交换机', '千兆8口'), '数字+中文乱序未命中');
  assert.ok(fuzzyMatch('SFP+ 10G 光模块', '10G SFP+'), '英文数字乱序未命中');
  assert.ok(fuzzyMatch('家用无线路由器', '家用路由'), '子序列未命中');
  assert.ok(!fuzzyMatch('超五类网线', '交换机'), '不相干词误命中');
});
t('v1.6.27 按匹配度排序（型号 > 名称 > 参数；同档越贴合越靠前）', () => {
  const { sortByMatchPriority } = require(path.join(ROOT, 'miniprogram/utils/search.js'));
  const ps = [
    { id: 'a', model: 'X', name: 'n', brand: 'b', categoryId: '', summary: '', unit: '', params: [{ label: '兼容', value: 'RG-S2910' }] },
    { id: 'b', model: 'RG-S2910', name: '交换机', brand: '锐捷', categoryId: '', summary: '千兆', unit: '', params: [] },
    { id: 'c', model: 'RG-S2910-24', name: 'RG-S2910 交换机', brand: '锐捷', categoryId: '', summary: '', unit: '', params: [] }
  ];
  const out = sortByMatchPriority(ps, 'RG-S2910').map(function (p) { return p.id; });
  assert.strictEqual(out.indexOf('a'), out.length - 1, '参数命中应排最后：' + out.join(','));
  assert.strictEqual(out[0], 'b', '型号精确命中应排第一：' + out.join(','));
});
t('v1.6.27 首页 filterList 走 fuzzyMatch（乱序匹配生效）', () => {
  assert.ok(/fuzzyMatch\(buildSearchText\(p\), kw\)/.test(idxSrc), '首页过滤未用 fuzzyMatch');
});
t('型号命中排最前、参数命中排最后（真行为）', () => {
  const { sortByMatchPriority, matchPriority } = require(path.join(ROOT, 'miniprogram/utils/search.js'));
  const ps = [
    { id: 'x', model: 'AAA', name: '参数命中', brand: 'B', categoryId: '', summary: '', params: [{ label: '兼容', value: 'RG-ES205C-P 替换' }] },
    { id: 'y', model: 'RG-ES205C-P', name: '交换机', brand: 'B', categoryId: '', summary: '', params: [] },
    { id: 'z', model: 'ZZ', name: 'RG-ES205C-P 同名', brand: 'B', categoryId: '', summary: '', params: [] }
  ];
  const out = sortByMatchPriority(ps, 'RG-ES205C-P').map(function (p) { return p.id; });
  assert.deepStrictEqual(out, ['y', 'z', 'x'], '排序不是 型号→名称→参数，实际 ' + out.join(','));
  assert.strictEqual(matchPriority(ps[1], 'RG-ES205C-P'), 0, '型号命中应返回 0');
  assert.strictEqual(matchPriority(ps[0], 'RG-ES205C-P'), 2, '参数命中应返回 2');
});

chain.then(function () {
  console.log('\n───────────────────────');
  console.log(fail === 0
    ? `${pass} 断言：${pass} 通过 / 0 失败`
    : `${pass + fail} 断言：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
});

// ══════════════ 工具 ══════════════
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

// 用 mock 真跑 index 页的 applyFilter：光看源码挡不住「换个写法又绕回去」
function mockIndexPage(opts) {
  const Module = require('module');
  const orig = Module._load;
  let pageDef = null;
  Module._load = function (request) {
    if (request.indexOf('services/product') >= 0) return {
      getAllProducts: async () => opts.products, peekProducts: () => opts.products,
      subscribeProducts: () => () => {}, invalidateProducts: () => {},
      commitProducts: () => {}, fetchByCategory: async () => [],
      getDataSource: () => 'cloud', getLastErrorText: () => ''
    };
    if (request.indexOf('services/rank') >= 0) return {
      getRank: async () => ({}), getLocal: () => ({}), subscribe: () => () => {},
      mark: () => {}, bumpLocal: () => {}, flushNow: () => {}
    };
    if (request.indexOf('utils/cloud') >= 0) return {
      callFunction: async () => ({ success: true, items: [], deleted: [] })
    };
    if (request.indexOf('utils/clipboard') >= 0) return { copySimple: () => {} };
    if (request.indexOf('services/erp') >= 0) return { erpApiStockAll: async () => ({}), driveJob: async () => ({}) };
    if (request.indexOf('utils/share') >= 0) return { shareCard: () => ({}), timelineCard: () => ({}) };
    return orig.apply(this, arguments);
  };
  global.Page = (o) => { pageDef = o; };
  global.getApp = () => ({ globalData: { role: 'admin', pricesAuthorized: {} } });
  global.wx = {
    getStorageSync: () => null, setStorageSync: () => {}, removeStorageSync: () => {},
    showToast: () => {}, showModal: () => {}, showLoading: () => {}, hideLoading: () => {},
    createSelectorQuery: () => ({ in: () => ({ select: () => ({ boundingClientRect: (f) => ({ exec: () => f(null) }) }) }) })
  };
  delete require.cache[require.resolve(INDEX_JS)];
  try { require(INDEX_JS); } finally { Module._load = orig; }

  // 造一个最小可用的 Page 实例
  const data = Object.assign({}, pageDef.data);
  const page = Object.assign({}, pageDef, {
    data,
    setData(patch, cb) { Object.assign(data, patch); if (cb) cb(); },
    createSelectorQuery: global.wx.createSelectorQuery
  });
  page.all = opts.products || [];
  page._cats = opts.cloudCats || [];
  return { page: page };
}

function sampleProducts() {
  return [
    { id: 'p1', model: 'RG-S2910', brand: '锐捷', categoryId: 'c1', summary: '千兆交换机' },
    { id: 'p2', model: 'RG-S2910G', brand: '锐捷', categoryId: 'c1', summary: '千兆交换机' },
    { id: 'p3', model: 'SW-TP-LINK', brand: '胜为', categoryId: 'c2', summary: '网络跳线' },
    { id: 'p4', model: 'SW-CAT6', brand: '胜为', categoryId: 'c2', summary: '六类网线' }
  ];
}

// 直接从首页源码里取出纯函数跑断言（sortList / sortCatsByOrd / applyPin）
function evalPureFns(src) {
  const names = ['sortList', 'sortCatsByOrd', 'applyPin'];
  const code = names.map((n) => {
    const marker = 'function ' + n;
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
  }).join('\n');
  const SORT_TABS = "const SORT_TABS=[];";
  const normModel = "function normModel(m){return String(m||'').trim().toLowerCase().replace(/[\\s_]+/g,'-');}";
  const shim = normModel + '\n' + SORT_TABS + '\n' + code;
  // eslint-disable-next-line no-new-func
  const f = new Function(shim + '\nreturn { sortList, sortCatsByOrd, applyPin };');
  return f();
}
