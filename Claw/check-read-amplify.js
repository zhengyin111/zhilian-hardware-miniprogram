// 守门：数据库「读请求」不得被代码放大（v1.5.72）
//
// 🚨 为什么必须有这个守门（2026-12-10 真实事故）：
//   云开发控制台报 `LimitExceeded.OutOfReadRequestQuota / Read overrun`，套餐 20 万次调用额度
//   在 12-09 晚被用光，小程序首页全线 `errCode -1`。排查发现额度里 88% 是**数据库读请求**，
//   而读请求只来自两个地方，两个都是「同一份数据被反复从头读」：
//     ① erpApi.jobStepStock 在**分页循环体内**调用 loadErpCodeToModel()（翻 erpGoods 全表 ≈ 19 读/页）
//        + writeStockSnapshot()（读一次 300KB 快照 + 写一次）；一轮 10 页 = 190 读 + 10 次大读
//     ② getProducts.fetchTierBand 在**每次增量**都扫 products 全表（100/页 × 31 页 ≈ 31 读）
//   两处都不是 bug，是「实现方式天然放大了 IO」，所以需要一个只看 IO 形状的守门。
//
// 判据分两层：
//   · 静态：读全表 / 读大文档不能出现在分页循环里；价档必须优先走预生成快照
//   · 运行期：把真源码摘出来喂假库跑，数「翻了几次全表」——静态断言看不出的放大，这里能数出来
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }
function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(function (l) { return l.replace(/(^|[^:])\/\/.*$/, '$1'); })
    .join('\n');
}

const ERP = read('cloudfunctions/erpApi/index.js');
const GP = read('cloudfunctions/getProducts/index.js');
const ERP_C = stripComments(ERP);
const GP_C = stripComments(GP);

function slice(src, from, to) {
  const a = src.indexOf(from);
  if (a < 0) return '';
  const b = src.indexOf(to, a);
  return (b > a) ? src.slice(a, b) : src.slice(a);
}

// ── 摘出真源码，供运行期断言使用 ──────────────────────────────
// ⚠️ 切片只能用**代码**做锚点：注释在 stripComments 之后已经不存在了，
//    拿注释当结束标记会一路切到文件末尾（于是把 exports.main 也装进 new Function → 直接崩）。
const ERP_MAP_SRC = slice(ERP_C, 'const ERP_MAP_DOC_ID', 'function buildStockMap');
// ② jobStepStock 整块（分页循环）
const JOB_STEP_SRC = slice(ERP_C, 'async function jobStepStock', 'async function autoStockSync');
// ③ autoStockSync 整块
const AUTO_SYNC_SRC = slice(ERP_C, 'async function autoStockSync', 'const ENSURE_DOC_ID');
// ④ getProducts 的价档工具（normKey / readBandDoc / saveBandDoc / bandStale / materializeBand / scanBandRows）
const BAND_SRC = slice(GP_C, 'const normKey =', 'async function handle(event)');
// ⑤ fetchTierBand（handle 内的闭包，只做静态判据）
const FETCH_BAND_SRC = slice(GP_C, 'const fetchTierBand = async function', 'const buildItem =');

// ── 假库：只回答「文档 / 分页查询」，并把每次读都记到 counter 上 ──
function mkErpEnv(state) {
  const db = {
    // 🚨 必须与真实环境**同行为**：集合已存在时 createCollection 会抛错（-501001）。
    //    之前这里写成「永远成功」，于是「建集合与写文档塞在同一个 try 里 → set 被跳过」
    //    这种 bug 在守门里完全隐形（R8 假绿），线上却每个冷容器都重翻一遍全表。
    //    线上 erpStock 早就存在，所以默认就按「已存在」模拟。
    createCollection: async function (name) {
      const cols = state.cols || (state.cols = { erpStock: 1, config: 1 });
      if (cols[name]) throw new Error('collection.create:fail -501001 collection already exists');
      cols[name] = 1;
    },
    collection: function (name) {
      return {
        doc: function (id) {
          return {
            get: async function () {
              if (name === 'erpStock' && id === 'erpMapIndex' && state.doc) return { data: state.doc };
              throw new Error('document.get:fail document does not exist');
            },
            set: async function (arg) { state.writes++; state.doc = arg.data; }
          };
        }
      };
    }
  };
  const fetchAll = async function () {
    state.fullScans++;
    const out = [];
    for (let i = 0; i < 1867; i++) out.push({ model: 'M' + i, erpCode: 'C' + i });
    return out;
  };
  return { db: db, fetchAll: fetchAll };
}

function loadErpMapModule(state) {
  const env = mkErpEnv(state);
  const fn = new Function('db', 'fetchAll', 'normModelKey',
    ERP_MAP_SRC + '\n return { loadErpCodeToModel: loadErpCodeToModel, invalidateErpMap: invalidateErpMap };');
  return fn(env.db, env.fetchAll, function (x) { return String(x == null ? '' : x).trim().toLowerCase(); });
}

function loadBandModule(db, cmd) {
  const fn = new Function('db', '_', BAND_SRC + '\n return { materializeBand: materializeBand, bandStale: bandStale, normKey: normKey };');
  return fn(db, cmd);
}

let pass = 0, fail = 0;
function ok(label, cond, detail) {
  if (cond) { pass++; console.log('✔ ' + label); }
  else { fail++; console.log('❌ ' + label + (detail ? '  → ' + detail : '')); }
}

console.log('数据库读请求放大守门（' + '静态 + 运行期' + '）\n');

// ────────────────────────────────────────────
// ① 库存同步：分页循环里不许翻全表 / 读写整份快照
// ────────────────────────────────────────────
console.log('① 库存同步（erpApi.jobStepStock / autoStockSync）');

ok('R1 jobStepStock 带 ctx 时不再按页写整份快照',
  /const accMode = !!\(ctx && ctx\.acc\);/.test(JOB_STEP_SRC)
  && /const snapRead = accMode \? null : await writeStockSnapshot\(map, 0\);/.test(JOB_STEP_SRC),
  '每页都「读整份快照 + 写整份快照」= 一轮 10 页 10 次大读 + 10 次大写');

ok('R2 本轮取完时把内存累积落一次盘（accMode 下整轮唯一一次写）',
  /if \(done && accMode\) \{[\s\S]{0,120}writeStockSnapshot\(ctx\.acc, 0, \{\}\)/.test(JOB_STEP_SRC),
  '没在 done 时写盘 = 整轮白跑');

ok('R3 autoStockSync 整轮复用同一个 ctx（不再每页各建一份累积）',
  /const ctx = \{ acc: \{\}, flushed: false, gotPages: 0 \};/.test(AUTO_SYNC_SRC)
  && /r = await jobStepStock\(JOB_ID, job, cfg, ctx\);/.test(AUTO_SYNC_SRC),
  '没把 ctx 传进 jobStepStock，accumulate 等于没接上');

ok('R4 没跑到 done（预算用完/中途失败）也要落盘，否则下一轮从头重扫',
  /if \(!ctx\.flushed && ctx\.gotPages > 0 && Object\.keys\(ctx\.acc\)\.length\)[\s\S]{0,200}writeStockSnapshot\(ctx\.acc, 0, \{\}\)/.test(AUTO_SYNC_SRC),
  '整轮不写 = 读请求翻倍');

ok('R4b 一页都没取到就不许写快照（否则 updatedAt 被刷成「刚刚」，把失败谎报成刚更新）',
  /ctx\.gotPages > 0/.test(AUTO_SYNC_SRC)
  && /ctx\.gotPages = \(Number\(ctx\.gotPages\) \|\| 0\) \+ 1;/.test(JOB_STEP_SRC),
  '缺少「成功取到页」的计数：全页失败时仍会把上一轮原值写回去并刷新时间');

ok('R5 writeStockSnapshot 支持传入 prev（调用方已在内存合过，跳过这次大读）',
  /async function writeStockSnapshot\(map, total, prevMap\)[\s\S]{0,400}prevMap \? \{ map: prevMap \} : await readStockSnapshot\(\)/.test(ERP_C),
  '没有 prev 参数 = 每页还要读一次 300KB 快照');

// 运行期：同一容器内连调两次，只允许翻一次 erpGoods 全表
const st1 = { fullScans: 0, writes: 0, doc: null };
const m1 = loadErpMapModule(st1);
(async function () {
  const a = await m1.loadErpCodeToModel();
  const b = await m1.loadErpCodeToModel();
  ok('R6 运行期：同一个容器里连取两次映射，全表只翻 1 次（原来每页翻一次）',
    st1.fullScans === 1, '实际翻了 ' + st1.fullScans + ' 次');
  ok('R7 运行期：映射表内容正确（编号→model）',
    a['c3'] === 'M3' && b['c3'] === 'M3' && Object.keys(a).length === 1867,
    'size=' + Object.keys(a).length);

  // 模拟冷容器：新实例只有持久化的缓存文档，不该再翻全表
  const st2 = { fullScans: 0, writes: 0, doc: st1.doc };
  const m2 = loadErpMapModule(st2);
  const c = await m2.loadErpCodeToModel();
  ok('R8 运行期：冷容器从 erpStock/erpMapIndex 恢复映射，全表翻 0 次（原来每次冷启动都翻）',
    st2.fullScans === 0 && c['c9'] === 'M9', '翻了 ' + st2.fullScans + ' 次');

  // 映射被改过 → 必须失效重扫，不能拿 2 小时前的旧表
  const st3 = { fullScans: 0, writes: 0, doc: st2.doc };
  const m3 = loadErpMapModule(st3);
  await m3.loadErpCodeToModel();
  m3.invalidateErpMap();
  await m3.loadErpCodeToModel();
  ok('R9 运行期：invalidateErpMap 之后必须重扫（改映射要立刻出库存）',
    st3.fullScans === 1, '翻了 ' + st3.fullScans + ' 次（应为 1：命中缓存 + 失效后重扫）');

  // ────────────────────────────────────────────
  // ② 价档窄带：不许每次增量都扫全表
  // ────────────────────────────────────────────
  console.log('\n② 增量价档窄带（getProducts.fetchTierBand）');

  const iRead = FETCH_BAND_SRC.indexOf('readBandDoc()');
  const iScan = FETCH_BAND_SRC.indexOf('scanBandRows()');
  const iStale = FETCH_BAND_SRC.indexOf('bandStale(doc)');
  ok('R10 先读预生成快照，再考虑扫全表（顺序不能反）',
    iRead > -1 && iScan > iRead, '快照读取没排在扫全表之前');
  ok('R11 扫全表只在「快照过期」分支里（真新鲜就早返回）',
    iStale > -1 && iScan > iStale && /return materializeBand\(doc, env\);/.test(FETCH_BAND_SRC),
    '没有「新鲜 → 早返回」，等于每次都还会往下扫');
  ok('R12 快照这条路整体失败要退回扫全表（优化不能变成价档丢失）',
    /catch \(e\) \{[\s\S]{0,300}scanBandRows\(\)/.test(FETCH_BAND_SRC));
  ok('R13 只有扫完整了才重建快照（半份快照会永久少价档）',
    /if \(fresh\.complete && fresh\.rows\.length\) await saveBandDoc\(fresh\);/.test(GP_C));
  ok('R14 水位查询只看 1 条（不能为了「不扫全表」又引入一次全表 count）',
    /updatedAt: _\.gt\(new Date\(at\)\)[\s\S]{0,120}\.field\(\{ _id: true \}\)\.limit\(1\)\.get\(\)/.test(GP_C));

  // 运行期：快照新鲜判定 + 按权限裁档
  const bandState = { queries: 0, throwQuery: false };
  const fakeDb = {
    collection: function () {
      return {
        where: function () {
          return {
            field: function () { return this; },
            limit: function () { return this; },
            get: async function () {
              bandState.queries++;
              if (bandState.throwQuery) throw new Error('query fail');
              return { data: bandState.rows || [] };
            }
          };
        }
      };
    }
  };
  const cmd = { gt: function (x) { return { $gt: x }; } };
  const band = loadBandModule(fakeDb, cmd);

  const freshDoc = { at: Date.now(), rows: [[1]], brands: [] };
  bandState.rows = [];
  bandState.queries = 0;
  const notStale = await band.bandStale(freshDoc);
  ok('R15 运行期：刚建好的快照 + 没有新变更 → 判定「新鲜」且只查 1 次',
    notStale === false && bandState.queries === 1, 'stale=' + notStale + ' queries=' + bandState.queries);

  bandState.rows = [{ _id: 'x' }];
  const staleWhenChanged = await band.bandStale(freshDoc);
  ok('R16 运行期：快照之后有商品被改 → 判定「过期」（必须重扫，否则价格停在旧值）',
    staleWhenChanged === true);

  bandState.throwQuery = true;
  const staleWhenErr = await band.bandStale(freshDoc);
  ok('R17 运行期：水位查不出来 → 保守当真过期（宁多扫一次，不下发过期价档）',
    staleWhenErr === true);
  bandState.throwQuery = false;

  const doc = {
    brands: ['锐捷', '华为'],
    rows: [
      ['p1', 0, 100, 120, 'rg-s2910'],
      ['p2', 1, 200, 260, 'hw-s5700'],
      ['p3', 0, null, null, 'rg-x']
    ]
  };
  const envWholesale = { bandNeedCost: true, bandNeedDealer: false, bandNeedStock: false, isAdmin: false, dealerAll: false, auth: { dealer: false }, dealerBrands: [], stockMap: null };
  const r1 = band.materializeBand(doc, envWholesale);
  ok('R18 运行期：工程商只拿成本价（不许出现经销商价）',
    r1[0][0] === 'p1' && r1[0][1] === 100 && r1[0][2] === null && r1[0][3] === '',
    JSON.stringify(r1[0]));

  const envDealer = { bandNeedCost: true, bandNeedDealer: true, bandNeedStock: false, isAdmin: false, dealerAll: false, auth: { dealer: true }, dealerBrands: ['锐捷'], stockMap: null };
  const r2 = band.materializeBand(doc, envDealer);
  const byKey = {};
  r2.forEach(function (r) { byKey[r[0]] = r; });
  ok('R19 运行期：经销商价按品牌放通（放通锐捷 → 华为那条不给经销商价）',
    byKey.p1[2] === 120 && byKey.p2[2] === null, JSON.stringify(byKey.p2));

  const envAdmin = { bandNeedCost: true, bandNeedDealer: true, bandNeedStock: false, isAdmin: true, dealerAll: false, auth: { dealer: false }, dealerBrands: [], stockMap: null };
  const r3 = band.materializeBand(doc, envAdmin);
  ok('R20 运行期：管理员全品牌（华为经销商价也要给）',
    r3.filter(function (r) { return r[0] === 'p2'; })[0][2] === 260);

  const envStock = { bandNeedCost: false, bandNeedDealer: false, bandNeedStock: true, isAdmin: false, dealerAll: false, auth: { dealer: false }, dealerBrands: [], stockMap: { 'rg-s2910': { qty: 4 }, 'hw-s5700': { qty: 0 } } };
  const r4 = band.materializeBand(doc, envStock);
  const s4 = {};
  r4.forEach(function (r) { s4[r[0]] = r; });
  // ⚠️ 「有快照但这条型号查不到」按无货算（out）—— 这是**原实现的口径**，不是本次引入的：
  //    快照存在即代表 ERP 侧有数，查不到只能是该型号没库存/没映射，因此不能留空（留空=不覆盖，
  //    会让上一次的旧值一直挂着）。留空只发生在「整份快照都没读到」时（见下一条）。
  ok('R21 运行期：库存标识按快照现算（有货 in / 0 件 out / 快照里没有也按 out）',
    s4.p1[3] === 'in' && s4.p2[3] === 'out' && s4.p3[3] === 'out',
    JSON.stringify([s4.p1, s4.p2, s4.p3]));

  const envNoSnap = { bandNeedCost: false, bandNeedDealer: false, bandNeedStock: true, isAdmin: false, dealerAll: false, auth: { dealer: false }, dealerBrands: [], stockMap: null };
  const r4b = band.materializeBand(doc, envNoSnap);
  ok('R21b 运行期：整份库存快照没读到 → 标识必须留空（不能谎报「全部无货」）',
    r4b.every(function (r) { return r[3] === ''; }), JSON.stringify(r4b[0]));

  const envNone = { bandNeedCost: false, bandNeedDealer: false, bandNeedStock: false, isAdmin: false, dealerAll: false, auth: { dealer: false }, dealerBrands: [], stockMap: null };
  const r5 = band.materializeBand(doc, envNone);
  ok('R22 运行期：无任何档位权限 → 价格与库存标识一个都不能出现（越权防线）',
    r5.every(function (r) { return r[1] === null && r[2] === null && r[3] === ''; }),
    JSON.stringify(r5[0]));

  // ────────────────────────────────────────────
  // ③ 反向注入：把修复改回去，必须变红（否则断言是哑的）
  // ────────────────────────────────────────────
  console.log('\n③ 反向注入自检（改坏 → 必须变红）');

  function red(label, testFn, brokenSrc) {
    let green = false;
    try { green = !!testFn(brokenSrc); } catch (e) { green = false; }
    ok(label + ' 注入后变红', green === false, '改回旧写法后断言仍是绿的 → 断言无效');
  }

  // 把「按页写整份快照」改回去
  const oldPerPage = JOB_STEP_SRC
    .replace(/const snapRead = accMode \? null : await writeStockSnapshot\(map, 0\);/, 'const snapRead = await writeStockSnapshot(map, 0);');
  red('R1', function (s) {
    return /const snapRead = accMode \? null : await writeStockSnapshot\(map, 0\);/.test(s);
  }, oldPerPage);

  // 把「映射缓存」改回去（直接每次翻全表）
  // ⚠️ 这条必须**异步结算**，不能塞进上面的同步 red()：async 函数返回 Promise（恒真），
  //    套进 red() 会变成「永远是绿的假断言」——正是本项目反复踩过的假绿形态。
  const oldNoCache = ERP_MAP_SRC
    .replace(/if \(!force && _erpMapCache && \(now - _erpMapAt\) < ERP_MAP_TTL\) return _erpMapCache;/, '')
    // 两级缓存都要拆掉：只拆内存那份时，第一次重建已经把文档缓存写进去了，
    // 第二次照样命中 → 注入「不变红」，看起来像断言失效，其实是注入没到位。
    .replace(/if \(!force && !_erpMapNeedRebuild\) \{/, 'if (false) {');
  await (async function () {
    const st = { fullScans: 0, writes: 0, doc: null };
    const m = loadErpMapModuleFrom(oldNoCache, st);
    await m.loadErpCodeToModel();
    await m.loadErpCodeToModel();
    ok('R6 注入后变红（去掉缓存 → 连取两次翻 2 次全表）', st.fullScans === 2, '实际 ' + st.fullScans);
  })();

  // 把「价档先读快照」改回去（每次扫全表）
  const oldBand = FETCH_BAND_SRC.replace('readBandDoc()', 'saveBandDoc()');
  red('R10', function (s) {
    const iRead = s.indexOf('readBandDoc()');
    const iScan = s.indexOf('scanBandRows()');
    return iRead > -1 && iScan > iRead;
  }, oldBand);

  // 把「只有扫完整才重建」改回去
  red('R13', function (s) { return /if \(fresh\.complete && fresh\.rows\.length\) await saveBandDoc\(fresh\);/.test(s); },
    GP_C.replace('if (fresh.complete && fresh.rows.length) await saveBandDoc(fresh);', 'await saveBandDoc(fresh);'));

  // 把「一页都没取到就不许写」改回去
  red('R4b', function (s) { return /ctx\.gotPages > 0 && Object\.keys/.test(s); },
    AUTO_SYNC_SRC.replace('ctx.gotPages > 0 && ', ''));

  console.log('\n───────────────────────');  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();

// 从任意源码文本装载映射模块（反向注入用）
function loadErpMapModuleFrom(src, state) {
  const env = mkErpEnv(state);
  const fn = new Function('db', 'fetchAll', 'normModelKey',
    src + '\n return { loadErpCodeToModel: loadErpCodeToModel, invalidateErpMap: invalidateErpMap };');
  return fn(env.db, env.fetchAll, function (x) { return String(x == null ? '' : x).toLowerCase(); });
}
