// 本地 harness：mock wx-server-sdk，真跑 getProducts 的 main。
// 覆盖：管理员/顾客/无用户 × 快照三态 + 身份读失败 + 商品读失败 + 分页模式 + diag 字段。
const Module = require('module');
const path = require('path');

let harnessOpenid = '';
let harnessUsers = [];
let harnessProducts = [];
let erpStockMode = 'missing';   // 'missing' | 'malformed' | 'good'
let usersMode = 'ok';           // 'ok' | 'fail'
let productsMode = 'ok';        // 'ok' | 'fail'
let productsGets = 0;           // products 集合 get() 次数（验证「提前止损」真的少扫）

function makeResult(data) { return Promise.resolve({ data }); }
const _ = { or: (a) => ({ $or: a }), and: (a) => ({ $and: a }) };

function collection(name) {
  const self = {
    _name: name, _skip: 0, _limit: 0, _taken: false,
    where() { return self; },
    orderBy() { return self; },
    skip(n) { self._skip = n; return self; },
    limit(n) { self._limit = n; return self; },
    field() { return self; },
    // count()：返回真实总数（cloudbase 语义）。服务端全量扫描走「先 count 再分片并发」。
    count() {
      if (name === 'products') return Promise.resolve({ total: harnessProducts.length });
      return Promise.resolve({ total: 0 });
    },
    doc() {
      return {
        get() {
          if (name === 'erpStock') {
            if (erpStockMode === 'missing') return Promise.reject(new Error('document not exists'));
            if (erpStockMode === 'malformed') return Promise.resolve({ data: { map: 'not-an-object' } });
            return Promise.resolve({ data: { map: { 'rg-s2910': { qty: 5 } }, updatedAt: 123 } });
          }
          return Promise.resolve({ data: {} });
        }
      };
    },
    get() {
      if (name === 'users') {
        if (usersMode === 'fail') return Promise.reject(new Error('users read failed'));
        return makeResult(harnessUsers);
      }
      if (name === 'products') {
        if (productsMode === 'fail') return Promise.reject(new Error('products read failed'));
        productsGets++;
        const h = self._limit || 100, s = self._skip || 0;
        return makeResult(harnessProducts.slice(s, s + h));
      }
      return makeResult([]);
    }
  };
  return self;
}

const db = { command: _, collection };
const cloud = {
  init() {}, database() { return db; },
  getWXContext() { return { OPENID: harnessOpenid }; },
  DYNAMIC_CURRENT_ENV: 'env-x'
};

const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'wx-server-sdk') return cloud;
  return origLoad.apply(this, arguments);
};

const fn = require(path.join(__dirname, '..', 'cloudfunctions', 'getProducts', 'index.js'));

let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✖ ' + label + (extra ? ('  ' + extra) : '')); }
}
async function call(event) {
  harnessOpenid = event.__openid || '';
  harnessUsers = event.__users || [];
  harnessProducts = event.__products || [];
  erpStockMode = event.__stock || 'missing';
  usersMode = event.__usersMode || 'ok';
  productsMode = event.__productsMode || 'ok';
  return await fn.main({ categoryId: '', ...(event.payload || {}) });
}

const ADMIN = [{ _openid: 'admin', role: 'admin', pricesAuthorized: { wholesale: true, dealer: true } }];
const ONE = [{ id: 'p1', name: 'x', model: 'RG-S2910', categoryId: 'c1', brand: '锐捷', retailPrice: 1, wholesalePrice: 2, dealerPrice: 3 }];

(async () => {
  console.log('— 1. 管理员 × 快照三态（不应崩，且不下发 stockStatus）');
  for (const mode of ['missing', 'malformed', 'good']) {
    const r = await call({ __openid: 'admin', __users: ADMIN, __stock: mode, __products: ONE });
    ok('快照=' + mode + ' 返回商品', r.list.length === 1 && r.dbReady === true, JSON.stringify(r.list[0] && r.list[0].stockStatus));
    ok('快照=' + mode + ' 管理员不挂 stockStatus', r.list[0].stockStatus === undefined);
    ok('快照=' + mode + ' diag 有 ms/scanned', typeof r.diag.ms === 'number' && r.diag.scanned === 1);
  }

  console.log('— 2. 授权顾客 showStock=true × 快照缺失（ERP 没映射=无货）');
  const rc = await call({ __openid: 'c', __users: [{ _openid: 'c', role: 'visitor', pricesAuthorized: { showStock: true } }], __stock: 'missing', __products: ONE });
  ok('未映射 → stockStatus=out', rc.list[0].stockStatus === 'out', JSON.stringify(rc.list[0].stockStatus));
  ok('showStock=true 回传', rc.showStock === true);

  console.log('— 3. 未授权顾客不该拿到库存状态');
  const rv = await call({ __openid: 'v', __users: [{ _openid: 'v', role: 'visitor', pricesAuthorized: {} }], __stock: 'good', __products: ONE });
  ok('未授权 → 无 stockStatus', rv.list[0].stockStatus === undefined);
  ok('未授权 → 无成本/经销价', rv.list[0].wholesalePrice === undefined && rv.list[0].dealerPrice === undefined);

  console.log('— 4. 身份读失败不能把商品一起判死（本次修的 bug）');
  const ru = await call({ __openid: 'x', __users: ADMIN, __usersMode: 'fail', __products: ONE });
  ok('users 读失败仍返回商品', ru.list.length === 1, 'listLen=' + ru.list.length);
  ok('dbReady 保持 true', ru.dbReady === true);
  ok('diag.usersErr 记录原因', /users read failed/.test(ru.diag.usersErr || ''), JSON.stringify(ru.diag.usersErr));

  console.log('— 5. 商品读失败：返回体而非裸抛，页面可区分「读失败」与「没有数据」');
  const rp = await call({ __openid: 'admin', __users: ADMIN, __productsMode: 'fail', __products: ONE });
  ok('list 空 + dbReady=false', rp.list.length === 0 && rp.dbReady === false);
  ok('diag.err 带真实原因', /products read failed/.test(rp.diag.err || ''), JSON.stringify(rp.diag.err));

  console.log('— 6. 分页模式（250 款：100 / 100 / 50）');
  const many = [];
  for (let i = 0; i < 250; i++) many.push({ id: 'p' + i, name: 'n' + i, model: 'M' + i, categoryId: 'c1', retailPrice: i });
  const p0 = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { skip: 0, limit: 100 }, __products: many });
  const p1 = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { skip: 100, limit: 100 }, __products: many });
  const p2 = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { skip: 200, limit: 100 }, __products: many });
  const p3 = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { skip: 300, limit: 100 }, __products: many });
  ok('skip=0 → 100 条 & hasMore', p0.list.length === 100 && p0.hasMore === true);
  ok('skip=100 → 100 条 & hasMore', p1.list.length === 100 && p1.hasMore === true);
  ok('skip=200 → 50 条 & 无更多', p2.list.length === 50 && p2.hasMore === false);
  ok('skip=300 → 0 条 & 无更多', p3.list.length === 0 && p3.hasMore === false);
  const pid = await call({ __openid: 'v', __users: [], payload: { productId: 'p9' }, __products: many });
  ok('productId 查询不因分页参数受影响（未传 skip/limit 走全量）', pid.list.length === 250 && pid.hasMore === false);

  console.log('— 6.5 大目录全量限流（2026-10-23 EXCEED_MAX_RESPONSE_SIZE）：仅新前端（supportHasMore）生效，1200 款 → 500 条 + hasMore，且只扫 5 页');
  const huge = [];
  for (let i = 0; i < 1200; i++) huge.push({ id: 'h' + i, name: 'n' + i, model: 'HM' + i, categoryId: 'c1', retailPrice: i });
  // 旧前端（不带 supportHasMore）：保持全量原样 —— 部署窗口期绝不能把线上列表截成 500 条
  const beforeOld = productsGets;
  const rOld = await call({ __openid: 'v', __users: [], __stock: 'good', payload: {}, __products: huge });
  ok('旧前端（无开关）不截断', rOld.list.length === 1200 && rOld.hasMore === false, 'listLen=' + rOld.list.length);
  ok('旧前端扫满 12 页（1200/100）', productsGets - beforeOld === 12, 'gets=' + (productsGets - beforeOld));
  // 新前端（带 supportHasMore）：全量只回 500 条 + hasMore，且**提前止损**只扫 5 页
  //（v1.4.2 修的线上超时：上一版扫完 19 页再砍 500 条，冷启动撞客户端 3 秒上限）
  const beforeCapped = productsGets;
  const rf = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { supportHasMore: true }, __products: huge });
  ok('全量模式截到 500 条', rf.list.length === 500, 'listLen=' + rf.list.length);
  ok('hasMore=true 交给前端续拉', rf.hasMore === true);
  ok('截断后仍是 _id 顺序前缀（首条 h0 / 末条 h499）', rf.list[0].id === 'h0' && rf.list[499].id === 'h499');
  ok('提前止损：只扫 5 页（500/100）', productsGets - beforeCapped === 5, 'gets=' + (productsGets - beforeCapped));
  const rCont = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { skip: 500, limit: 100 }, __products: huge });
  ok('skip=500 续拉正常', rCont.list.length === 100 && rCont.list[0].id === 'h500' && rCont.hasMore === true);
  // 类目模式不受限流影响（数据量小，且前端 fetchByCategory 不处理 hasMore）
  const rCat = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { categoryId: 'c1', supportHasMore: true }, __products: huge });
  ok('类目模式不截断', rCat.list.length === 1200 && rCat.hasMore === false, 'listLen=' + rCat.list.length);
  // 详情模式同理不受影响（harness 的 where 不过滤，返回全量，但断言点在「无 hasMore」）
  const rDet = await call({ __openid: 'v', __users: [], __stock: 'good', payload: { productId: 'h7' }, __products: huge });
  ok('详情模式不截断', rDet.list.length === 1200 && rDet.hasMore === false, 'listLen=' + rDet.list.length);

  console.log('— 7. 极端入参（event 缺失）必须兜成正常返回体，绝不能裸抛');
  let r7 = null, threw7 = null;
  try { r7 = await fn.main(undefined); } catch (e) { threw7 = e; }
  ok('event=undefined 不裸抛', !threw7, threw7 && threw7.message);
  ok('event=undefined 返回 diag.err', !!(r7 && r7.diag && r7.diag.err), JSON.stringify(r7 && r7.diag));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('THREW ->', (e && e.stack) || e); process.exit(2); });
