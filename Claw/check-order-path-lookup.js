// 验证：订单详情页能「只靠订单号」打开 —— 这是微信订单中心 Path 登记的前提。
//
// 🚨 为什么必须有这个守门：
//   微信「支付与交易 → 订单管理 → 订单信息录入」要求登记小程序商品订单详情 Path，
//   Path 里必须带 `${商品订单号}` 占位符。微信从「我-订单与卡包」跳回小程序时，
//   **只会带商户订单号**，不会带我们库里的 _id（库主键）。
//   原实现 `getOrder` 只认 orderId（= 库主键）→ 微信跳回来必然「订单不存在」，
//   闭环断掉，Path 登记了也白登记。这是个「登记了配置但功能实际跑不通」的暗坑。
//
//   本脚本用**真源码切片**装载 getOrder，配一个内存库跑真实查询逻辑，断言：
//     ① 只给 orderNo 也能查到单
//     ② orderId 优先（给了两个时按 orderId 命中）
//     ③ 两者都查不到 → 明确报「订单不存在」，不是崩
//     ④ 归属校验不被绕过（别人单号查不到）
//     ⑤ 前端 load() 成功后回填真实 orderId（否则 10 处写操作会传空主键）
//   再做**反向注入**：把 orderNo 分支改回「只认 orderId」→ 断言必须变红，
//   并自证注入真的改到了源码（避免「正则没命中所以假绿」）。
//
// 全程只跑内存库 + 真源码切片，不出网、不连任何真实服务。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ERP_ORDER = path.join(ROOT, 'cloudfunctions', 'getOrder', 'index.js');
const PAGE_ORDER = path.join(ROOT, 'miniprogram', 'pages', 'order', 'detail.js');
const SVC_ORDER = path.join(ROOT, 'miniprogram', 'pages', 'order', 'services', 'order.js');

let pass = 0, fail = 0;
function ok(name, cond, why) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (why ? '  ← ' + why : '')); }
}
// red(name, stillHolds)：stillHolds = 注入后**该断言是否仍然成立**。
// 期望：注入后断言不再成立（stillHolds === false）→ 判据有鉴别力 → 通过。
// 若仍成立 → 判据抓不到这个回归 → 失败（这就是「假绿」）。
function red(name, stillHolds, why) {
  if (stillHolds) { fail++; console.log('  ✗ [反向注入] ' + name + (why ? '  ← ' + why : '')); }
  else { pass++; console.log('  ✓ [反向注入] ' + name + ' 正确变红'); }
}

function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map(function (l) { return l.replace(/(^|[^:])\/\/.*$/, '$1'); }).join('\n');
}

const ORDER_SRC = stripComments(fs.readFileSync(ERP_ORDER, 'utf8'));
const PAGE_SRC = stripComments(fs.readFileSync(PAGE_ORDER, 'utf8'));
const SVC_SRC = stripComments(fs.readFileSync(SVC_ORDER, 'utf8'));

// ── 内存库：只实现 getOrder 用到的查询能力 ────────────────────────────────
// 关键：where({orderNo}) 必须**精确等值**匹配（不能模糊），否则断言不严谨。
// 另：记录每次查询用了什么条件，好断言「按单号查没有退化成全表扫」。
function makeDB(seed) {
  const docs = (seed || []).map(function (d) { return JSON.parse(JSON.stringify(d)); });
  const QUERIES = [];
  function match(doc, cond) {
    if (!cond) return true;
    if (cond.__or) return cond.__or.some(function (c) { return match(doc, c); });
    return Object.keys(cond).every(function (k) {
      const v = cond[k];
      if (v && v.__regex) return v.__regex.test(String(doc[k] == null ? '' : doc[k]));
      return doc[k] === v;
    });
  }
  const db = {
    QUERIES: QUERIES,
    collection: function (name) {
      return {
        doc: function (id) {
          return {
            get: async function () {
              QUERIES.push({ name: name, type: 'doc', id: id });
              const hit = docs.find(function (d) { return d._id === id; });
              if (!hit) throw new Error('document.get:fail document does not exist');
              return { data: JSON.parse(JSON.stringify(hit)) };
            }
          };
        },
        where: function (cond) {
          QUERIES.push({ name: name, type: 'where', cond: cond });
          const q = {
            _limit: null,
            limit: function (n) { q._limit = n; return q; },
            get: async function () {
              let out = docs.filter(function (d) { return match(d, cond); });
              if (q._limit != null) out = out.slice(0, q._limit);
              return { data: JSON.parse(JSON.stringify(out)) };
            },
            count: async function () {
              return { total: docs.filter(function (d) { return match(d, cond); }).length };
            }
          };
          return q;
        }
      };
    }
  };
  return db;
}

// ── 装载真源码的 getOrder.main ───────────────────────────────────────────
// 只切 exports.main 这一段，把外部依赖（db / resolveIsAdmin / resolveCustomer…）注入。
function loadGetOrder(src, db, isAdmin) {
  const start = src.indexOf('exports.main = async (event)');
  if (start < 0) throw new Error('切不到 exports.main');
  const body = src.slice(start);
  // ⚠️ `exports` 不是全局对象，必须注入 —— 否则 new Function 里直接 ReferenceError。
  //    把它换成本地的 ex，再 return ex.main。
  // v1.6.11：getOrder 的管理口径改走 resolveIsAdminSuper（超管 / 公司管理员），测试同步注入同名替身
  const fn = new Function('db', 'cloud', 'resolveIsAdminSuper', 'resolveCustomer', 'exports',
    body + '\n return exports.main;');
  const ex = {};
  fn(db, { getWXContext: function () { return { OPENID: 'OPENID_TEST' }; } },
    async function () { return !!isAdmin; },
    async function () { return {}; },
    ex);
  return ex.main;
}

(async function () {
  console.log('\n=== A. getOrder 按订单号查单（真源码 + 内存库）===');

  const SEED = [
    { _id: 'DOCID_A', orderNo: '20260716-0001', _openid: 'OPENID_TEST', total: 100, status: 'pending' },
    { _id: 'DOCID_B', orderNo: '20260716-0002', _openid: 'OTHER_OPENID', total: 200, status: 'shipped' }
  ];

  // ① 只给 orderNo 也能查到单
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(ORDER_SRC, db, false);
    const res = await main({ orderNo: '20260716-0001' });
    ok('只给 orderNo 也能查到订单', !!(res && res.success && res.order),
      '返回 ' + JSON.stringify(res && { success: res.success, errMsg: res.errMsg }));
    ok('查到的是同一张单（orderNo 一致）',
      !!(res && res.order && res.order.orderNo === '20260716-0001'),
      '实际拿到 ' + JSON.stringify(res && res.order && res.order.orderNo));
  }

  // ② orderId 优先：两个都给时按 orderId 命中，且不额外按单号查（省一次读）
  //    ⚠️ 这里用**管理员**身份 + 别人的单：管理员本来就该能打开任意单，
  //    而如果误用非管理员 + 别人的单，会被归属校验正确拒绝 → 拿到 null，
  //    那是「测试数据选错」而不是「orderId 不优先」，别混淆这两种失败。
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(ORDER_SRC, db, true);   // isAdmin = true
    const res = await main({ orderId: 'DOCID_B', orderNo: '20260716-0001' });
    const q = db.QUERIES.filter(function (x) { return x.name === 'orders'; });
    const byOrderNo = q.filter(function (x) { return x.type === 'where' && x.cond && x.cond.orderNo; });
    ok('orderId 优先：给了两个时按 orderId 命中',
      !!(res && res.order && res.order.orderNo === '20260716-0002'),
      '实际拿到 ' + JSON.stringify(res && res.order && res.order.orderNo));
    ok('orderId 命中后不再按单号查（不浪费一次读请求）', byOrderNo.length === 0,
      '按单号又查了 ' + byOrderNo.length + ' 次');
  }

  // ③ 两者都查不到 → 明确报「订单不存在」，不是崩
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(ORDER_SRC, db, false);
    const res = await main({ orderNo: 'NOT_EXIST_NO' });
    ok('查不到时返回「订单不存在」而非异常',
      !!(res && res.success === false && res.errMsg === '订单不存在'),
      '返回 ' + JSON.stringify(res));
    const res2 = await main({});
    ok('两个参数都不给时返回「缺参数」',
      !!(res2 && res2.success === false && res2.errMsg === '缺参数'),
      '返回 ' + JSON.stringify(res2));
  }

  // ④ 归属校验不被绕过：别人的单号查不到（非管理员）
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(ORDER_SRC, db, false);
    const res = await main({ orderNo: '20260716-0002' });   // _openid = OTHER_OPENID
    ok('按单号查不能绕过归属校验（别人的单被拒）',
      !!(res && res.success === false),
      '竟然查到了别人的单：' + JSON.stringify(res && res.order && res.order.orderNo));
  }

  // ⑤ 按单号查是精确匹配 + limit(1)，不许退化成全表扫
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(ORDER_SRC, db, false);
    await main({ orderNo: '20260716-0001' });
    const whereQ = db.QUERIES.filter(function (x) { return x.type === 'where' && x.cond && x.cond.orderNo; });
    ok('按单号查走 where 精确匹配（不是正则/不是扫全表）', whereQ.length === 1,
      'where 查询次数 ' + whereQ.length);
    ok('按单号查的条件就是纯等值 orderNo',
      !!(whereQ[0] && whereQ[0].cond && whereQ[0].cond.orderNo === '20260716-0001' &&
        Object.keys(whereQ[0].cond).length === 1),
      '条件是 ' + JSON.stringify(whereQ[0] && whereQ[0].cond));
  }

  // ⑥ 管理员只带订单号也能打开别人的单 —— Path 登记后的真实场景：
  //    管理员从微信订单中心点进来，URL 里只有订单号。
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(ORDER_SRC, db, true);
    const res = await main({ orderNo: '20260716-0002' });   // 别人的单
    ok('管理员只带订单号也能打开任意单（Path 跳回的真实场景）',
      !!(res && res.success && res.order && res.order.orderNo === '20260716-0002'),
      '返回 ' + JSON.stringify(res && { success: res.success, errMsg: res.errMsg }));
  }

  console.log('\n=== B. 前端：详情页能只靠订单号打开 + 回填主键 ===');

  ok('services/order.js 的 getOrder 同时传 orderId 与 orderNo',
    /callFunction\('getOrder',\s*\{\s*orderId:\s*orderId\s*\|\|\s*'',\s*orderNo:\s*orderNo\s*\|\|\s*''\s*(?:,\s*viewAs:\s*viewAsFlag\(\)\s*)?\}\)/.test(SVC_SRC),
    '没同时传两个 → 微信跳回只带单号时查不到');
  ok('services/order.js 的 getOrder 形参含 orderNo',
    /async function getOrder\(orderId,\s*orderNo\)/.test(SVC_SRC),
    '形参没接 orderNo');

  ok('详情页 load() 调用 getOrder 时传了 orderNo',
    /getOrder\(this\.data\.orderId,\s*this\.data\.orderNo\)/.test(PAGE_SRC),
    'load() 没传 orderNo → 微信跳回来查不到单');
  ok('ERP 轮询同样传 orderNo（否则轮询会查空）',
    (PAGE_SRC.match(/getOrder\(this\.data\.orderId,\s*this\.data\.orderNo\)/g) || []).length >= 2,
    '只改了一处调用点');

  ok('详情页 onLoad 从 URL 取 orderNo',
    /orderNo:\s*options\.orderNo\s*\|\|\s*options\.orderId\s*\|\|\s*''/.test(PAGE_SRC),
    'onLoad 没取 options.orderNo');

  // 🚨 关键：回填 orderId —— 详情页有 10 处写操作依赖 this.data.orderId。
  //    微信跳回只带订单号时 orderId 为空，不回填就会把空主键发给发货/改价/开单接口。
  ok('load() 成功后回填真实 orderId（写操作不传空主键）',
    /orderId:\s*order\.orderId\s*\|\|\s*order\._id\s*\|\|\s*this\.data\.orderId/.test(PAGE_SRC),
    '没回填 → 跳回后发货/改价/开单全部传空 orderId');
  ok('load() 成功后回填 orderNo',
    /orderNo:\s*order\.orderNo\s*\|\|\s*this\.data\.orderNo/.test(PAGE_SRC),
    '没回填 orderNo');

  console.log('\n=== C. 反向注入（改坏必须变红）===');

  // 注入1：把 orderNo 分支整段拿掉 → 「只给 orderNo 也能查到单」必须变红
  const inj1 = ORDER_SRC.replace(
    /if \(!order && orderNo\) \{[\s\S]*?\n  \}/,
    'if (false) {\n  }');
  ok('注入前置：注入1 真的改到了源码', inj1 !== ORDER_SRC, '正则没匹配上，注入无效');
  {
    const db = makeDB(SEED);
    const main = loadGetOrder(inj1, db, false);
    const res = await main({ orderNo: '20260716-0001' });
    red('注入1：去掉 orderNo 分支后「只给 orderNo 也能查到单」', !!(res && res.success && res.order),
      '注入后仍然查到了 → 断言没鉴别力');
  }

  // 注入2：去掉 orderId 回填 → 「回填真实 orderId」必须变红
  const inj2 = PAGE_SRC.replace(
    /orderId:\s*order\.orderId\s*\|\|\s*order\._id\s*\|\|\s*this\.data\.orderId/,
    'orderId: this.data.orderId');
  ok('注入前置：注入2 真的改到了源码', inj2 !== PAGE_SRC, '正则没匹配上，注入无效');
  red('注入2：去掉 orderId 回填后「回填真实 orderId」',
    /orderId:\s*order\.orderId\s*\|\|\s*order\._id\s*\|\|\s*this\.data\.orderId/.test(inj2),
    '注入后判据仍成立 → 断言没鉴别力');

  // 注入3：前端不传 orderNo → 判据必须变红
  const inj3 = SVC_SRC.replace(
    /callFunction\('getOrder',\s*\{\s*orderId:\s*orderId\s*\|\|\s*'',\s*orderNo:\s*orderNo\s*\|\|\s*''\s*(?:,\s*viewAs:\s*viewAsFlag\(\)\s*)?\}\)/,
    "callFunction('getOrder', { orderId: orderId || '' })");
  ok('注入前置：注入3 真的改到了源码', inj3 !== SVC_SRC, '正则没匹配上，注入无效');
  red('注入3：前端不传 orderNo 后「同时传两个」',
    /callFunction\('getOrder',\s*\{\s*orderId:\s*orderId\s*\|\|\s*'',\s*orderNo:\s*orderNo\s*\|\|\s*''\s*(?:,\s*viewAs:\s*viewAsFlag\(\)\s*)?\}\)/.test(inj3),
    '注入后判据仍成立 → 断言没鉴别力');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.log('异常：' + (e && e.stack || e));
  process.exit(1);
});
