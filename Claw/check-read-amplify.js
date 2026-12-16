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
// ⚠️ 结束锚点不能用注释/常量名（注释已被 strip 掉、常量会被重命名）——v1.5.75 就因为
//    删掉了 ENSURE_DOC_ID 这个锚点，切片一路吃到文件末尾，把 exports.main 也装进了
//    new Function。这里锚在「自愈那一节的第一个常量」上。
const AUTO_SYNC_SRC = slice(ERP_C, 'async function autoStockSync', 'const STOCK_ENSURE_TTL');
// ④ getProducts 的价档工具（normKey / readBandDoc / saveBandDoc / bandStale / materializeBand / scanBandRows）
const BAND_SRC = slice(GP_C, 'const normKey =', 'async function handle(event)');
// ⑤ fetchTierBand（handle 内的闭包，只做静态判据）
const FETCH_BAND_SRC = slice(GP_C, 'const fetchTierBand = async function', 'const buildItem =');
// ⑥ stockAll 整段（v1.5.74：这里曾是比库存同步更猛的全表读来源，上一轮完全漏掉）
const STOCK_ALL_SRC = slice(ERP_C, "case 'stockAll': {", "case 'stockRefresh': {");
// ⑦ ensureColl（建集合内存化）
const ENSURE_COLL_SRC = slice(ERP_C, 'const _collReady = {}', 'async function fetchAll');
// ⑧ 快照读（v1.5.75：一次读要把 map + cron + ensure 全带出来，且冷容器不许白建集合）
// ⑨ 痕迹写入（单字段 update，绝不能 set 整份 —— 会抹掉 map）
// ⑩ 快照写入
// ⚠️ 这三个函数都是 async：拿「下一个 async function 的名字」当结束锚点，切片尾部会剩下
//    一个孤零零的 `async`（`async function x` 的前半截），装进 new Function 就是
//    「ReferenceError: async is not defined」。所以统一走 sliceAsync（把尾巴的 async 剪掉）。
function sliceAsync(src, start, nextStart) {
  return slice(src, start, nextStart).replace(/\s*async\s*$/, '');
}
const SNAP_READ_SRC = sliceAsync(ERP_C, 'async function readStockSnapshot', 'async function writeTraceField');
const TRACE_WRITE_SRC = sliceAsync(ERP_C, 'async function writeTraceField', 'async function writeStockSnapshot');
const SNAP_WRITE_SRC = sliceAsync(ERP_C, 'async function writeStockSnapshot', 'const JOB_COLL');

// ── 假库：只回答「文档 / 分页查询」，并把每次读都记到 counter 上 ──
function mkErpEnv(state) {
  const db = {
    // 🚨 必须与真实环境**同行为**：集合已存在时 createCollection 会抛错（-501001）。
    //    之前这里写成「永远成功」，于是「建集合与写文档塞在同一个 try 里 → set 被跳过」
    //    这种 bug 在守门里完全隐形（R8 假绿），线上却每个冷容器都重翻一遍全表。
    //    线上 erpStock 早就存在，所以默认就按「已存在」模拟。
    createCollection: async function (name) {
      state.createCalls = (state.createCalls || 0) + 1;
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
            set: async function (arg) { state.writes++; state.doc = arg.data; },
            // v1.5.74：invalidateErpMap 用 update 把持久化文档 at 置 0（跨容器失效）。
            // 真实环境对不存在的文档是**静默 updated:0**（不报错），这里必须同行为。
            update: async function (arg) {
              state.updates = (state.updates || 0) + 1;
              if (!state.doc) return { stats: { updated: 0 } };
              state.doc = Object.assign({}, state.doc, arg.data);
              return { stats: { updated: 1 } };
            }
          };
        }
      };
    }
  };
  const fetchAll = async function () {
    state.fullScans++;                 // 失败也算一次尝试（调用方据此判断「重试了」）
    if (state.failScan) throw new Error('collection.get:fail -502005 database collection not exists');
    const out = [];
    for (let i = 0; i < 1867; i++) out.push({ model: 'M' + i, erpCode: 'C' + i });
    return out;
  };
  return { db: db, fetchAll: fetchAll };
}

// ensureColl 是模块级函数（在切片之外），运行期注入一个行为等价的桩；
// 「桩本身是否已经被内存化」由静态断言 R27/R28 单独守。
function mkEnsureColl(db) {
  const ready = {};
  return async function (name) {
    if (ready[name]) return;
    try { await db.createCollection(name); } catch (e) { /* 已存在 */ }
    ready[name] = true;
  };
}

function loadErpMapModule(state) {
  const env = mkErpEnv(state);
  const fn = new Function('db', 'fetchAll', 'normModelKey', 'ensureColl', 'rdInc',
    ERP_MAP_SRC + '\n return { loadErpCodeToModel: loadErpCodeToModel, invalidateErpMap: invalidateErpMap, loadErpMap: loadErpMap };');
  return fn(env.db, env.fetchAll, function (x) { return String(x == null ? '' : x).trim().toLowerCase(); }, mkEnsureColl(env.db), function () {});
}

function loadBandModule(db, cmd, src) {
  const body = src || BAND_SRC;
  const fn = new Function('db', '_', body + '\n return { materializeBand: materializeBand, bandStale: bandStale, normKey: normKey };');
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
  /if \(done && accMode\) \{[\s\S]{0,120}writeStockSnapshot\(ctx\.acc, 0, \{\}, ctx\.trace\)/.test(JOB_STEP_SRC),
  '没在 done 时写盘 = 整轮白跑');

ok('R3 autoStockSync 整轮复用同一个 ctx（不再每页各建一份累积）',
  /const ctx = \{ acc: \{\}, flushed: false, gotPages: 0, trace: null \};/.test(AUTO_SYNC_SRC)
  && /r = await jobStepStock\(JOB_ID, job, cfg, ctx\);/.test(AUTO_SYNC_SRC),
  '没把 ctx 传进 jobStepStock，accumulate 等于没接上');

ok('R4 没跑到 done（预算用完/中途失败）也要落盘，否则下一轮从头重扫',
  /if \(!ctx\.flushed && ctx\.gotPages > 0 && Object\.keys\(ctx\.acc\)\.length\)[\s\S]{0,200}writeStockSnapshot\(ctx\.acc, 0, \{\}, ctx\.trace\)/.test(AUTO_SYNC_SRC),
  '整轮不写 = 读请求翻倍');

ok('R4b 一页都没取到就不许写快照（否则 updatedAt 被刷成「刚刚」，把失败谎报成刚更新）',
  /ctx\.gotPages > 0/.test(AUTO_SYNC_SRC)
  && /ctx\.gotPages = \(Number\(ctx\.gotPages\) \|\| 0\) \+ 1;/.test(JOB_STEP_SRC),
  '缺少「成功取到页」的计数：全页失败时仍会把上一轮原值写回去并刷新时间');

ok('R5 writeStockSnapshot 支持传入 prev（调用方已在内存合过，跳过这次大读）',
  /async function writeStockSnapshot\(map, total, prevMap, trace\)[\s\S]{0,400}prevMap \? \{ map: prevMap \} : await readStockSnapshot\(\)/.test(ERP_C),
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

  // ── v1.5.74 新增：缓存毒化 / 跨容器失效 / 空表 ─────────────────
  // 读失败绝不能把「空映射」当结果缓存下来（一次抖动毒化 2 小时，全站库存建键消失）
  // ⚠️ 必须把缓存文档置为**过期**（at=0）：给一份新鲜文档的话会直接命中缓存，
  //    压根走不到重建，这条断言就测不到失败路径（第一次写就是踩了这个坑）。
  const staleDoc = { map: { c1: 'M1' }, mapped: { m1: true }, at: 0, n: 1 };
  const stBad = { fullScans: 0, writes: 0, doc: staleDoc, failScan: true };
  const mBad = loadErpMapModule(stBad);
  const rBad = await mBad.loadErpMap();
  ok('R23 运行期：映射表读失败 → 标记 degraded，且绝不落盘（不覆盖既有缓存文档）',
    rBad.degraded === true && stBad.writes === 0 && stBad.doc === staleDoc,
    'degraded=' + rBad.degraded + ' writes=' + stBad.writes);

  const rBad2 = await mBad.loadErpMap();
  ok('R24 运行期：读失败的结果不进缓存 → 下次调用必须重试（不能「失败一次，2 小时不再试」）',
    stBad.fullScans === 2 && rBad2.degraded === true, '翻了 ' + stBad.fullScans + ' 次');

  // 文档里是空表 → 不算命中，必须重建
  const stEmpty = { fullScans: 0, writes: 0, doc: { map: {}, mapped: {}, at: Date.now(), n: 0 } };
  const mEmpty = loadErpMapModule(stEmpty);
  const rEmpty = await mEmpty.loadErpMap();
  ok('R25 运行期：缓存文档是空表 → 不算命中，必须重建（否则全站已映射型号库存全部消失）',
    stEmpty.fullScans === 1 && !rEmpty.degraded && Object.keys(rEmpty.codeToModel).length === 1867,
    '翻了 ' + stEmpty.fullScans + ' 次 / 键数 ' + Object.keys(rEmpty.codeToModel || {}).length);

  // 文档自述 1000 条、实际只剩 200 条（被截断写过）→ 不可信
  const truncDoc = { map: {}, mapped: {}, at: Date.now(), n: 1000 };
  for (let i = 0; i < 200; i++) truncDoc.map['c' + i] = 'M' + i;
  const stTrunc = { fullScans: 0, writes: 0, doc: truncDoc };
  const mTrunc = loadErpMapModule(stTrunc);
  await mTrunc.loadErpMap();
  ok('R26 运行期：缓存文档被截断（实际条数 < 自述 n 的八成）→ 判不可信并重建',
    stTrunc.fullScans === 1, '翻了 ' + stTrunc.fullScans + ' 次');

  // 跨容器失效：A 容器改映射 → 持久化文档 at 置 0 → B 容器（新实例）必须重扫
  const stA = { fullScans: 0, writes: 0, doc: null };
  const mA = loadErpMapModule(stA);
  await mA.loadErpCodeToModel();          // A 建好缓存文档
  mA.invalidateErpMap();                  // A 改了映射
  await new Promise(function (r) { setTimeout(r, 0); });   // 等 update 的 Promise 落地
  const docAfterInvalidate = stA.doc;     // update 之后是新对象（at=0）
  // B 是另一个容器：只有持久化文档（含 A 置的 at=0），没有 A 的内存缓存
  const stB = { fullScans: 0, writes: 0, doc: docAfterInvalidate };
  const mB = loadErpMapModule(stB);
  await mB.loadErpCodeToModel();
  ok('R27 运行期：别的容器能看到失效标记（at 置 0）→ 必须重扫，不能继续用旧映射',
    stB.fullScans === 1, 'B 容器翻了 ' + stB.fullScans + ' 次（0 = 跨容器失效没生效）');

  // 批量写映射（一次导入可能几百条）只许标记一次，不能每条都写一次文档
  const stBulk = { fullScans: 0, writes: 0, updates: 0, doc: docAfterInvalidate };
  const mBulk = loadErpMapModule(stBulk);
  mBulk.invalidateErpMap();
  mBulk.invalidateErpMap();
  mBulk.invalidateErpMap();
  mBulk.invalidateErpMap();
  await new Promise(function (r) { setTimeout(r, 0); });
  ok('R28 运行期：批量改映射只把持久化文档标记一次（4 次 invalidate → 1 次 update）',
    stBulk.updates === 1, '实际 update ' + stBulk.updates + ' 次');

  // ── stockAll 不许再翻全表（v1.5.74）────────────────────────────
  ok('R29 stockAll 不得出现 fetchAll(erpGoods)（它是首页每 5 分钟一次的高频路径）',
    STOCK_ALL_SRC.length > 0 && !/fetchAll\(\s*db\.collection\('erpGoods'\)/.test(STOCK_ALL_SRC)
    && /await loadErpMap\(\)/.test(STOCK_ALL_SRC),
    STOCK_ALL_SRC.length === 0 ? '切片没取到（锚点变了）' : '仍在全表读，或没走 loadErpMap');

  ok('R30 stockAll 读不到映射表必须如实失败，不许拿空 mapped 继续下发',
    /if \(em\.degraded\)[\s\S]{0,300}success: false/.test(STOCK_ALL_SRC),
    '空 mapped 会让前端把整页商品标成「未映射」');

  // 传输体积：只下发已映射型号那套键（前端三个消费点都按 model 查，pusercode 键从不使用）
  ok('R37 stockAll 只下发已映射型号的键（两套键全发 = 白传一半体积，逼近 3 秒上限）',
    /if \(mapped\[k\] === true\) outMap\[k\] = src\[k\];/.test(STOCK_ALL_SRC),
    '又把 pusercode 键全发出去了');

  // ── v1.5.75：一次 stockAll 到底读几次库 ───────────────────────
  // 痕迹（cron / ensure）原来各是一个 config 小文档 → 首页每次白付 2 次读。
  // 它们现在住进 erpStock/snapshot（stockAll 本来就整份读），固定读 3 次 → 1 次。
  ok('R38 stockAll 不再单独读痕迹文档（cron/ensure 从快照对象里取）',
    STOCK_ALL_SRC.length > 0
    && !/readCronState\(\)/.test(STOCK_ALL_SRC)
    && !/readEnsureState\(\)/.test(STOCK_ALL_SRC)
    && /const cron = snapshot\.cron;/.test(STOCK_ALL_SRC)
    && /const ens = snapshot\.ensure;/.test(STOCK_ALL_SRC),
    '仍在为痕迹多读两次小文档 = 首页每次多 2 次读');

  ok('R39 stockAll 把本次真实读次数上报（返回体 rd + 日志各一行）',
    /rdReset\(\)/.test(STOCK_ALL_SRC)
    && /const rd = rdGet\(\);/.test(STOCK_ALL_SRC)
    && /fromCache: true, rd: rd,/.test(STOCK_ALL_SRC)
    && /console\.log\('\[stockAll\] rd=' \+ rd/.test(STOCK_ALL_SRC),
    '没有 rd：控制台只能看环境级日汇总，没人能回答「一次 stockAll 读几次」');

  ok('R40 readStockSnapshot 一次读带出 map + cron + ensure，且冷容器不再白建集合',
    /d\.cron && typeof d\.cron === 'object'/.test(SNAP_READ_SRC)
    && /d\.ensure && typeof d\.ensure === 'object'/.test(SNAP_READ_SRC)
    && !/ensureColl\('erpStock'\)/.test(SNAP_READ_SRC),
    '仍在读路径里 createCollection（集合早就存在，必抛 = 每个冷容器白付一次请求）');

  // 痕迹写入只能 update 单字段；set 必须被「文档确实不存在」这条判据包住
  const iSetGuard = TRACE_WRITE_SRC.indexOf('if (!exists)');
  const iSetCall = TRACE_WRITE_SRC.indexOf('ref.set(');
  ok('R41 痕迹只 update 单字段写进快照（set 整份会把 300KB 的 map 抹掉）',
    /ref\.update\(\{ data: payload \}\)/.test(TRACE_WRITE_SRC)
    && iSetGuard > -1 && iSetCall > iSetGuard,
    'iGuard=' + iSetGuard + ' iSet=' + iSetCall + '（set 不在 !exists 分支里 = 会抹掉 map）');

  // 🚨 v1.5.77 翻案（2026-12-16 线上事故）：R41b 在 v1.5.75 时判「必须 update」，
  //    直接把快照写入推成 document.update.fail —— 型号键含点号（DC5.5）时 update 当嵌套路径
  //    解析，整份写被拒，快照停更两天。正解 = set 整体写 + 显式把 cron/ensure 带回 payload。
  ok('R41b 快照写入必须 set 整体写（update 遇点号型号键 document.update.fail）',
    /await ref\.set\(\{ data: payload \}\)/.test(SNAP_WRITE_SRC)
    && !/ref\.update\(/.test(SNAP_WRITE_SRC),
    '写成 update = 快照里 DC5.5 这类点号键触发 document.update.fail（v1.5.75 事故）');

  ok('R41c set 前把 cron/ensure 合并进 payload（否则每次写库存就清掉同步痕迹）',
    /payload\.cron = t\.cron/.test(SNAP_WRITE_SRC)
    && /payload\.ensure = t\.ensure/.test(SNAP_WRITE_SRC)
    && /if \(!t\) \{[\s\S]{0,120}readStockSnapshot\(\)/.test(SNAP_WRITE_SRC),
    'set 会清空没写出的字段：不带回痕迹 = 定时同步成功却显示「从没跑过」');

  // 📌 不再断言注释内容：切片走 strip 后注释全被去掉，注释断言必然假绿/假红。
  //    防「改回 update」靠 R41b 的强判据 + R41e/R41g 的运行期点心号键注入，而非读注释。

  // 运行期：用真源码跑一遍写快照，假库的 update 对点号键抛错（贴近线上真库行为），
  // set 则把 map 当一个整体字段写进去。这样「set → 点号键安全」不是靠读注释自证。
  const wSnap = loadSnapWriteHarness(SNAP_WRITE_SRC);
  const traceIn = { cron: { at: 11, ok: true }, ensure: { phase: 'done' } };
  const wOut = await wSnap.run({ 'DC5.5': 3, 'XS12-050100L': 9 }, 2, {}, traceIn);
  const wDoc = wSnap.state.doc;
  ok('R41e 运行期：点号键型号随 set 整份写入，不被当嵌套路径拒绝',
    wDoc && wDoc.map && wDoc.map['DC5.5'] === 3 && wDoc.map['XS12-050100L'] === 9
    && wSnap.state.setCalls === 1 && wSnap.state.updateCalls === 0,
    'update=' + wSnap.state.updateCalls + ' set=' + wSnap.state.setCalls
    + ' map=' + JSON.stringify(wDoc && wDoc.map));

  ok('R41f 运行期：写快照后 cron/ensure 痕迹仍在（set 没清掉同文档字段）',
    wDoc && wDoc.cron && wDoc.cron.ok === true && wDoc.ensure && wDoc.ensure.phase === 'done',
    JSON.stringify(wDoc && { cron: wDoc.cron, ensure: wDoc.ensure }));

  // 反向注入的 update 版必须真的抛 document.update.fail（证明 R41e 的假库不是摆设）
  const badSnapWrite = SNAP_WRITE_SRC.replace(
    /await ref\.set\(\{ data: payload \}\);/, 'await ref.update({ data: payload });');
  const wBad = loadSnapWriteHarness(badSnapWrite);
  let badThrew = false;
  try { await wBad.run({ 'DC5.5': 3 }, 1, {}, traceIn); } catch (e) { badThrew = /update\.fail/.test(String(e && e.message)); }
  ok('R41g 反向注入自证：改回 update → 点号键触发 document.update.fail 变红',
    badThrew, '假库 update 未抛点号键错误，R41e 是假绿');

  ok('R42 writeTraceField 判 updated:0 后再 get 分清「文档不存在」和「内容没变」',
    /stats && r\.stats\.updated/.test(TRACE_WRITE_SRC)
    && /const d = await ref\.get\(\);/.test(TRACE_WRITE_SRC),
    '判 0 就直接 set = 内容没变时把 map 抹掉（update 静默 0 行的经典坑）');

  // 运行期：真源码跑 stockAll，数读了几次库（这是唯一能回答「一次调用几次读」的判据）
  const hotSnap = {
    map: { m1: { qty: 7 } }, total: 1, updatedAt: Date.now(),
    cron: { at: Date.now(), ok: true, phase: 'done', total: 1 },
    ensure: { at: Date.now(), ok: true, phase: 'done' }
  };
  const hHot = loadStockAllHarness({ snapshot: hotSnap, src: STOCK_ALL_SRC });
  const rHot = await hHot.run();
  ok('R43 运行期：热容器一次 stockAll = 1 次库读（修复前 3 次：快照 + stockCron + stockEnsure）',
    rHot && rHot.rd === 1 && hHot.state.gets === 1,
    'rd=' + (rHot && rHot.rd) + ' 实际 get ' + hHot.state.gets + ' 次');

  ok('R44 运行期：痕迹随快照一起下发（cron / ensure 都有值，不再显示「从没跑过」）',
    rHot && rHot.cron && rHot.cron.ok === true && rHot.ensure && rHot.ensure.phase === 'done',
    JSON.stringify(rHot && rHot.cron));

  // 冷容器 / 文档不存在：只许 1 次失败读，不许额外建集合试图
  const hCold = loadStockAllHarness({ snapshot: null, src: STOCK_ALL_SRC });
  const rCold = await hCold.run();
  ok('R45 运行期：还没快照时也只用 1 次读（不额外 createCollection、不额外读痕迹）',
    rCold && rCold.rd === 1, 'rd=' + (rCold && rCold.rd));

  // ── 建集合不许在热路径上反复白调 ──────────────────────────────
  ok('R31 ensureColl 已内存化（成功建过一次就不再调）',
    /if \(_collReady\[name\]\) return;/.test(ENSURE_COLL_SRC), '没有内存标志 = 每次调用都白往返一次必失败的建集合');
  ok('R32 热路径（快照读写 / 任务文档）不再裸调 createCollection',
    !/try \{ await db\.createCollection\('erpStock'\); \} catch/.test(ERP_C)
    && !/try \{ await db\.createCollection\(JOB_COLL\); \} catch/.test(ERP_C),
    '仍有性能路径每次调用都打一次必失败的 createCollection');

  ok('R33 价档快照落盘前先保障 config 集合存在（否则 set 静默失败，优化等于没做）',
    /async function saveBandDoc[\s\S]{0,400}createCollection\('config'\)/.test(GP_C),
    'config 不存在时写不进去且无任何报错');

  // 快照版本：行格式变了（v2 加了隐藏标记位），旧快照必须判不可用，否则隐藏商品照发
  ok('R36 价档快照带版本号，读取时版本不符一律重建（防旧行格式绕过新防护）',
    /const BAND_DOC_VERSION = 2;/.test(GP_C)
    && /if \(Number\(d\.v\) !== BAND_DOC_VERSION\) return null;/.test(GP_C)
    && /v: BAND_DOC_VERSION,/.test(GP_C),
    '没有版本门：部署后旧快照会被继续使用，隐藏商品价档照常下发');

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
    /updatedAt: _\.gt\(new Date\(at(?: - \d+)?\)\)[\s\S]{0,120}\.field\(\{ _id: true \}\)\.limit\(1\)\.get\(\)/.test(GP_C));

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

  // 隐藏商品（第 6 位=1）：共用快照里有它们的价档，服务端必须自己过滤掉
  const docH = {
    brands: ['锐捷'],
    rows: [
      ['h1', 0, 100, 120, 'rg-a', 1],
      ['v1', 0, 200, 220, 'rg-b', 0]
    ]
  };
  const envNonAdminH = { bandNeedCost: true, bandNeedDealer: true, bandNeedStock: true, isAdmin: false, dealerAll: false, auth: { dealer: false }, dealerBrands: [], stockMap: {} };
  const rH = band.materializeBand(docH, envNonAdminH);
  ok('R34 运行期：隐藏商品的价档对非管理员整行不下发（共用快照必须服务端过滤）',
    rH.length === 1 && rH[0][0] === 'v1', JSON.stringify(rH));

  const envAdminH = Object.assign({}, envNonAdminH, { isAdmin: true });
  ok('R35 运行期：管理员仍能看到隐藏商品的价档（这些商品要能维护）',
    band.materializeBand(docH, envAdminH).length === 2);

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
    .replace(/if \(!force && _erpMapCache && \(now - _erpMapAt\) < ERP_MAP_TTL\) \{[\s\S]{0,120}?\n  \}/, '')
    .replace(/if \(!force && _erpMapCache && \(now - _erpMapAt\) < ERP_MAP_TTL\) return[^\n]*\n/, '')
    // 两级缓存都要拆掉：只拆内存那份时，第一次重建已经把文档缓存写进去了，
    // 第二次照样命中 → 注入「不变红」，看起来像断言失效，其实是注入没到位。
    .replace(/if \(!force && !_erpMapNeedRebuild\) \{/, 'if (false) {');
  ok('注入前置：R6 的注入真的改到源码了', oldNoCache !== ERP_MAP_SRC, '内存缓存那段没匹配上');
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

  // ── v1.5.74 新判据的反向注入 ───────────────────────────────────
  // 注入：映射表读失败被吞成「空表」（这正是原 bug 的形态）
  const oldSwallow = ERP_MAP_SRC.replace(/goods = null;\s*\n\s*readErr =/, 'goods = [];\n    readErr = ');
  ok('注入前置：R23 的注入真的改到源码了', oldSwallow !== ERP_MAP_SRC, '正则没匹配上，注入无效');
  await (async function () {
    const st = { fullScans: 0, writes: 0, doc: null, failScan: true };
    const m = loadErpMapModuleFrom(oldSwallow, st);
    const r = await m.loadErpMap();
    ok('R23 注入后变红（读失败被当成空表 → degraded 丢失）',
      r.degraded !== true, 'degraded=' + r.degraded + ' → 断言是哑的');
  })();

  // 注入：invalidateErpMap 只清内存、不标记持久化文档（原来的写法）
  const oldInvalidate = ERP_MAP_SRC.replace(
    "Promise.resolve(db.collection('erpStock').doc(ERP_MAP_DOC_ID).update({ data: { at: 0 } }))",
    'Promise.resolve()');
  ok('注入前置：R27 的注入真的改到源码了', oldInvalidate !== ERP_MAP_SRC, '正则没匹配上，注入无效');
  await (async function () {
    const stA2 = { fullScans: 0, writes: 0, doc: null };
    const mA2 = loadErpMapModuleFrom(oldInvalidate, stA2);
    await mA2.loadErpCodeToModel();
    mA2.invalidateErpMap();
    await new Promise(function (r) { setTimeout(r, 0); });
    const stB2 = { fullScans: 0, writes: 0, doc: stA2.doc };
    const mB2 = loadErpMapModuleFrom(oldInvalidate, stB2);
    await mB2.loadErpCodeToModel();
    ok('R27 注入后变红（失效只清本容器 → 别的容器继续用旧映射）',
      stB2.fullScans !== 1, 'B 容器翻了 ' + stB2.fullScans + ' 次');
  })();

  // 注入：stockAll 改回全表读
  const oldStockAll = STOCK_ALL_SRC.replace('await loadErpMap()', "await fetchAll(db.collection('erpGoods'), {})");
  ok('注入前置：R29 的注入真的改到源码了', oldStockAll !== STOCK_ALL_SRC, '正则没匹配上，注入无效');
  red('R29', function (s) {
    return s.length > 0 && !/fetchAll\(\s*db\.collection\('erpGoods'\)/.test(s);
  }, oldStockAll);

  // 注入：把「痕迹从快照里取」改回「各读一个小文档」（v1.5.75 之前的写法）
  const oldTrace = STOCK_ALL_SRC.replace('const cron = snapshot.cron;', 'const cron = await readCronState();');
  ok('注入前置：R38 的注入真的改到源码了', oldTrace !== STOCK_ALL_SRC, '正则没匹配上，注入无效');
  red('R38', function (s) { return !/readCronState\(\)/.test(s); }, oldTrace);
  // 运行期也要红：多出来的那次小文档读必须被 rd 数出来
  const hOld = loadStockAllHarness({ snapshot: hotSnap, src: oldTrace });
  const rOld = await hOld.run();
  ok('R43 注入后变红（痕迹改回单独读 → 一次 stockAll 变 2 次读）',
    rOld.rd !== 1, 'rd=' + rOld.rd + '（仍是 1 = 这条运行期断言是哑的）');

  // 注入：readStockSnapshot 改回「先 ensureColl 再 get」（冷容器白付一次必失败的建集合）
  const oldSnapRead = SNAP_READ_SRC.replace(
    'async function readStockSnapshot() {',
    "async function readStockSnapshot() {\n  await ensureColl('erpStock');");
  ok('注入前置：R40 的注入真的改到源码了', oldSnapRead !== SNAP_READ_SRC, '正则没匹配上，注入无效');
  red('R40', function (s) { return !/ensureColl\('erpStock'\)/.test(s); }, oldSnapRead);

  // 注入：快照写入改回 update（v1.5.75 事故复发：点号键 → document.update.fail）
  const oldSnapWrite = SNAP_WRITE_SRC.replace(
    /await ref\.set\(\{ data: payload \}\);/, 'await ref.update({ data: payload });');
  ok('注入前置：R41b 的注入真的改到源码了', oldSnapWrite !== SNAP_WRITE_SRC, '正则没匹配上，注入无效');
  red('R41b', function (s) { return /await ref\.set\(\{ data: payload \}\)/.test(s); }, oldSnapWrite);

  // 注入：set 时不带回痕迹（定时同步成功却显示「从没跑过」）
  const oldNoTrace = SNAP_WRITE_SRC.replace('if (t && t.cron) payload.cron = t.cron;', '')
    .replace('if (t && t.ensure) payload.ensure = t.ensure;', '');
  ok('注入前置：R41c 的注入真的改到源码了', oldNoTrace !== SNAP_WRITE_SRC, '正则没匹配上，注入无效');
  red('R41c', function (s) { return /payload\.cron = t\.cron/.test(s); }, oldNoTrace);

  // 注入：rd 不上报（控制台又变成「只能看环境级日汇总」）
  const oldNoRd = STOCK_ALL_SRC.replace('fromCache: true, rd: rd,', 'fromCache: true,');
  ok('注入前置：R39 的注入真的改到源码了', oldNoRd !== STOCK_ALL_SRC, '正则没匹配上，注入无效');
  red('R39', function (s) { return /fromCache: true, rd: rd,/.test(s); }, oldNoRd);


  // 注入：ensureColl 去掉内存标志（每次调用都白调一次必失败的建集合）
  red('R31', function (s) { return /if \(_collReady\[name\]\) return;/.test(s); },
    ENSURE_COLL_SRC.replace('if (_collReady[name]) return;', ''));

  // 注入：价档快照不建 config 集合（set 静默失败 = 优化白做）
  red('R33', function (s) { return /async function saveBandDoc[\s\S]{0,400}createCollection\('config'\)/.test(s); },
    GP_C.replace("createCollection('config')", "createCollection('config_typo')"));

  // 注入：隐藏商品行不过滤（共用快照把隐藏商品的价档发给所有人）
  const BAND_SRC_NO_FILTER = BAND_SRC.replace('if (r[5] === 1 && !env.isAdmin) continue;', '');
  ok('注入前置：R34 的注入真的改到源码了', BAND_SRC_NO_FILTER !== BAND_SRC, '正则没匹配上，注入无效');
  const bandBroken = loadBandModule(fakeDb, cmd, BAND_SRC_NO_FILTER);
  ok('R34 注入后变红（去掉隐藏行过滤 → 非管理员拿到隐藏商品价档）',
    bandBroken.materializeBand(docH, envNonAdminH).length !== 1,
    '去掉过滤后仍只回 1 行 → 断言是哑的');

  console.log('\n───────────────────────');  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();

// 从任意源码文本装载映射模块（反向注入用）
function loadErpMapModuleFrom(src, state) {
  const env = mkErpEnv(state);
  const fn = new Function('db', 'fetchAll', 'normModelKey', 'ensureColl', 'rdInc',
    src + '\n return { loadErpCodeToModel: loadErpCodeToModel, invalidateErpMap: invalidateErpMap, loadErpMap: loadErpMap };');
  return fn(env.db, env.fetchAll, function (x) { return String(x == null ? '' : x).trim().toLowerCase(); }, mkEnsureColl(env.db), function () {});
}

// ── stockAll 运行期夹具（v1.5.75）──────────────────────────────
// 目标：把「首页每 5 分钟调一次」的那个 action 真跑起来，数它到底读了几次库。
// 这是本守门里**唯一**能直接回答「一次 stockAll 花几次读」的判据 —— 控制台只能看到
// 整个环境一天的汇总，函数级/action 级的读数没人替你统计，只能自己数。
// ⚠️ readStockSnapshot 用**真源码**装载（不是桩），否则「只读 1 次」是自证。
function loadStockAllHarness(opts) {
  const state = { gets: 0, docReads: 0 };
  const snapshotDoc = opts.snapshot;
  const db = {
    collection: function () {
      return {
        doc: function () {
          return {
            get: async function () {
              state.gets++;
              if (!snapshotDoc) throw new Error('document.get:fail document does not exist');
              return { data: snapshotDoc };
            },
            set: async function () { },
            update: async function () { return { stats: { updated: 1 } }; }
          };
        }
      };
    }
  };
  function rdInc(n) { state.docReads += (Number(n) || 1); }
  const snapGetter = new Function('db', 'rdInc', 'STOCK_SNAPSHOT_ID',
    SNAP_READ_SRC + '\n return readStockSnapshot;')(db, rdInc, 'snapshot');
  const body = opts.src
    .replace("case 'stockAll': {", 'async function run() {');
  const fn = new Function('readStockSnapshot', 'loadErpMap', 'normModelKey', 'STOCK_TTL',
    'rdReset', 'rdInc', 'rdGet', 'readCronState', 'console', body + '\n return run;');
  const loadErpMap = async function () {
    return { codeToModel: { k1: 'M1' }, mapped: { m1: true }, degraded: false };
  };
  const run = fn(
    snapGetter, loadErpMap,
    function (x) { return String(x == null ? '' : x).trim().toLowerCase(); },
    30 * 60 * 1000,
    function () { state.docReads = 0; }, rdInc,
    function () { return state.docReads; },
    // 只有反向注入时才用得上的旧读法：它自己记一次读，好证明断言能抓到「回退成 3 读」
    async function () { state.gets++; state.docReads++; return { at: 1, ok: true, phase: 'done' }; },
    { log: function () { } }
  );
  return { run: run, state: state };
}

// ── 写快照运行期夹具（v1.5.77）──────────────────────────────
// 假库的 update 严格模拟线上：data 里任何对象的键含点号 → 抛 document.update.fail
// （wx-server-sdk 把 map 里的 `DC5.5` 当 `map.DC5.5` 嵌套路径解析，整份更新被拒）。
// set 则把整个 data 当一个文档值写入，不解析里面的键 —— 这是 v1.5.77 修复的核心机制。
function loadSnapWriteHarness(src) {
  const state = { doc: null, setCalls: 0, updateCalls: 0, gets: 0 };
  function hasDottedKey(obj) {
    if (!obj || typeof obj !== 'object') return false;
    for (const k of Object.keys(obj)) {
      if (k.indexOf('.') > -1) return true;
      if (hasDottedKey(obj[k])) return true;
    }
    return false;
  }
  const db = {
    createCollection: async function () { },
    collection: function () {
      return {
        doc: function () {
          return {
            get: async function () { state.gets++; return { data: state.doc }; },
            set: async function (arg) { state.setCalls++; state.doc = JSON.parse(JSON.stringify(arg.data)); },
            update: async function (arg) {
              state.updateCalls++;
              // 线上真库行为：点号键在参数解析阶段就被拒（早于文档存在性判断），
              // 所以必须放在 !state.doc 之前 —— 否则注入版会因「文档不存在」提前返回，
              // 点号键那条错误永远走不到，R41g 就变成假绿。
              if (hasDottedKey(arg.data)) throw new Error('document.update.fail');
              if (!state.doc) return { stats: { updated: 0 } };
              state.doc = Object.assign({}, state.doc, arg.data);
              return { stats: { updated: 1 } };
            }
          };
        }
      };
    }
  };
  function rdInc() { }
  async function ensureColl() { }
  const readStockSnapshot = async function () {
    state.gets++;
    const d = state.doc;
    if (!d) return { map: {}, updatedAt: 0, exists: false, cron: null, ensure: null };
    return { map: d.map || {}, updatedAt: d.updatedAt || 0, exists: true, cron: d.cron || null, ensure: d.ensure || null };
  };
  const fn = new Function('db', 'rdInc', 'ensureColl', 'readStockSnapshot', 'STOCK_SNAPSHOT_ID',
    src + '\n return writeStockSnapshot;');
  const write = fn(db, rdInc, ensureColl, readStockSnapshot, 'snapshot');
  return { run: write, state: state };
}
