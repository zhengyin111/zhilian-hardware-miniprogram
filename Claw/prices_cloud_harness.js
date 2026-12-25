// Claw/prices_cloud_harness.js
// 云函数 updatePrices 内存冒烟：用 mock 的 db / wx-server-sdk 跑真实代码，
// 盯死「鉴权、命中范围、空值不清零、非法整行拦、超量拒绝、审计落地」六件事。
// 云端代码不像前端能随时点，改完必须在这里跑一遍再部署。
// 临时冒烟：用内存 mock 跑 updatePrices，验证鉴权/匹配/写入/回读/返回结构
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const SRC = path.resolve(__dirname, '../cloudfunctions/updatePrices/index.js');
// updatePrices 现在是薄壳，真实逻辑在 ./priceCore.js 里。vm 沙箱里的 require 只认
// 'wx-server-sdk'，相对路径必须按**被加载文件所在目录**解析，否则报 MODULE_NOT_FOUND。
const CF_DIR = path.dirname(SRC);

const PRODUCTS = [
  { _id: 'p1', model: 'RG-EG2105 V2', retailPrice: 1580, wholesalePrice: 1280, dealerPrice: 1180 },
  { _id: 'p2', model: 'AP-740', retailPrice: 900, wholesalePrice: 700, dealerPrice: 650 },
  { _id: 'p3', model: 'SW-8P', retailPrice: 320, wholesalePrice: 240, dealerPrice: 220 }
];
let USERS = [{ _openid: 'u1', openid: 'u1', role: 'admin' }];
const LOGS = [];
let updateCount = 0;

function match(row, cond) {
  return Object.keys(cond).every(function (k) {
    const c = cond[k];
    if (c && c.$in) return c.$in.indexOf(row[k]) >= 0;
    return row[k] === c;
  });
}

function makeChain(baseRows, cond) {
  let rows = baseRows;
  if (cond) rows = rows.filter(function (r) { return match(r, cond); });
  const chain = {
    where: function (c2) { return makeChain(baseRows, c2); },
    field: function () { return chain; },
    limit: function () { return chain; },
    orderBy: function () { return chain; },
    skip: function () { return chain; },
    get: async function () { return { data: rows.map(function (r) { return Object.assign({}, r); }) }; },
    count: async function () { return { total: rows.length }; },
    add: async function (opt) { LOGS.push(opt.data); return { _id: 'log1' }; },
    doc: function (id) {
      return {
        update: async function (opt) {
          const t = baseRows.find(function (r) { return r._id === id; });
          if (!t) return { stats: { updated: 0 } };
          Object.assign(t, opt.data);
          updateCount++;
          return { stats: { updated: 1 } };
        },
        get: async function () { return { data: baseRows.find(function (r) { return r._id === id; }) }; }
      };
    }
  };
  return chain;
}

const db = {
  collection: function (name) {
    if (name === 'users') return makeChain(USERS, null);
    if (name === 'products') return makeChain(PRODUCTS, null);
    return makeChain([], null);
  },
  command: {
    in: function (arr) { return { $in: arr }; },
    remove: function () { return { $remove: true }; }   // v1.8.64：priceCore 写 deletedAt: _.remove()，mock 补齐
  },
  serverDate: function () { return 'SERVER_DATE'; },
  createCollection: async function () {}
};

const cloudMock = {
  init: function () {},
  DYNAMIC_CURRENT_ENV: 'env',
  database: function () { return db; },
  getWXContext: function () { return { OPENID: 'u1' }; }
};

const sandbox = {
  module: { exports: {} },
  exports: {},
  console: console,
  require: function (p) {
    if (p === 'wx-server-sdk') return cloudMock;
    if (p.charAt(0) === '.') return require(path.resolve(CF_DIR, p));
    return require(p);
  },
  Promise: Promise, Date: Date, Number: Number, Math: Math, isFinite: isFinite, Object: Object, Array: Array, String: String, JSON: JSON
};
sandbox.exports = sandbox.module.exports;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);
const main = sandbox.module.exports.main;

let pass = 0, fail = 0;
function ok(c, label, extra) {
  if (c) { pass++; console.log('✅ ' + label); }
  else { fail++; console.log('❌ ' + label + (extra ? ' → ' + JSON.stringify(extra) : '')); }
}

(async () => {
  // 1) 正常两行 + 一个不存在的型号
  let r = await main({ items: [
    { __row: 2, model: 'RG-EG2105 V2', retailPrice: 1680 },
    { __row: 3, model: 'AP-740', retailPrice: 950, wholesalePrice: '' },
    { __row: 4, model: 'NOT-EXIST-01', retailPrice: 100 }
  ] });
  ok(r.success === true, 'S1 正常调用返回 success', r);
  ok(r.updated === 2, 'S2 只更新命中的 2 款', r.updated);
  ok(r.notFound.length === 1 && r.notFound[0].model === 'NOT-EXIST-01', 'S3 不存在的型号进 notFound');
  ok(PRODUCTS[0].retailPrice === 1680, 'S4 零售价真的写进库');
  ok(PRODUCTS[1].retailPrice === 950 && PRODUCTS[1].wholesalePrice === 700, 'S5 空值不清零（成本价保持 700）');

  // 2) 非管理员
  USERS = [{ _openid: 'u1', openid: 'u1', role: 'visitor' }];
  r = await main({ items: [{ model: 'AP-740', retailPrice: 1 }] });
  ok(r.success === false && /无权限/.test(r.errMsg), 'S6 非管理员被拒', r);
  USERS = [{ _openid: 'u1', openid: 'u1', role: 'admin' }];

  // 3) 非法价格整行拦下
  const before = PRODUCTS[0].retailPrice;
  r = await main({ items: [{ __row: 5, model: 'RG-EG2105 V2', retailPrice: 'abc', wholesalePrice: 999 }] });
  ok(r.invalid.length === 1 && r.updated === 0, 'S7 非法价格整行拦下', r);
  ok(PRODUCTS[0].retailPrice === before, 'S8 非法行没有写入任何字段');

  // 4) 超量保护
  const many = [];
  for (let i = 0; i < 200; i++) many.push({ model: 'AP-740', retailPrice: 1 });
  r = await main({ items: many });
  ok(r.success === false && /最多/.test(r.errMsg), 'S9 超过单次上限被拒', r.errMsg);

  // 5) 审计写入
  ok(LOGS.length >= 1 && LOGS[0].updated === 2, 'S10 审计记录写入 priceLogs', LOGS.length);

  console.log('\n云端冒烟：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error('异常:', e); process.exit(1); });
