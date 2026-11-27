// check-import-uncat-fallback.js —— v1.5.51「导入未分类兜底下沉到云端」守门。
//
// 背景：用户连丢两批导入（力锐斯 13 行、智慧光迅 6 行），完成页却都弹「导入完成」。
// 根因链：旧版前端把映射不到的类别存成空 categoryId 发上来 → 云端 importProducts
// 对空 categoryId 是**整行跳过**（warnings 里有跳过原因但 added+updated=0）→
// 旧版完成页不判 0 行照样弹成功（假成功）。v1.5.46 把兜底做在前端（UNCAT 桶），
// 但管理员手机上的体验版旧于该版时照样丢行——云端才是唯一权威，兜底必须在云端。
//
// 本 harness mock wx-server-sdk **真跑** importProducts.main()（非源码切片）：
//   T1 旧版前端载荷（categoryId='' + categoryName 有值）→ 归 UNCAT 桶落库，绝不丢行
//   T2 类别名也没有的垃圾行 → 仍跳过（无法归类的行没有救的意义）
//   T3 新版前端载荷（categoryId='__uncat__'）→ 原样落库（回归）
//   T4 已有同型号 + 增加模式 → skipped（幂等回归）
//   T5 云端类别配置读不到（config 挂了）→ 兜底照常生效（降级不阻断）
//   T6 覆盖模式 → added=0、updated=N（按型号命中校正）
const Module = require('module');
const path = require('path');

// ── 可控云端场景 ──
let S = {
  openid: '',
  users: [],            // users 集合
  products: [],         // products 集合（已有文档）
  configOk: true,       // config/categories 读取是否正常
  catItems: []          // 云端类别 items
};
let addedDocs = [];     // col.add 落库捕获
let updatedDocs = [];   // doc().update 捕获

const _ = {
  in: (arr) => ({ $in: arr }),
  remove: () => ({ $remove: 1 })
};

function matchesWhere(where, doc) {
  const keys = Object.keys(where || {});
  return keys.every((k) => {
    const cond = where[k];
    if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) {
      return cond.$in.indexOf(doc[k]) >= 0;
    }
    return doc[k] === cond;
  });
}

function collection(name) {
  const self = {
    _name: name,
    where(w) { self._where = w; return self; },
    orderBy() { return self; },
    skip(n) { self._skip = n; return self; },
    limit(n) { self._limit = n; return self; },
    get() {
      if (name === 'users') {
        if (S.usersFail) return Promise.reject(new Error('users read failed'));
        return Promise.resolve({ data: S.users.filter((u) => u._openid === (self._where && self._where._openid)) });
      }
      if (name === 'products') {
        // fetchModelIndex：where({model:_.in(part)})，返回命中的**完整文档**（含 _id）
        const w = self._where || {};
        const hit = S.products.filter((d) => matchesWhere(w, d));
        return Promise.resolve({ data: hit.map((d) => Object.assign({}, d)) });
      }
      return Promise.resolve({ data: [] });
    },
    add(o) { addedDocs.push(JSON.parse(JSON.stringify(o.data))); return Promise.resolve({ _id: 'new_' + addedDocs.length }); },
    doc(id) {
      return {
        get() {
          if (name === 'config') {
            if (!S.configOk) return Promise.reject(new Error('config read failed'));
            if (id === 'categories') return Promise.resolve({ data: { items: S.catItems } });
            return Promise.resolve({ data: {} });
          }
          const d = S.products.find((x) => x._id === id);
          return d ? Promise.resolve({ data: Object.assign({}, d) }) : Promise.reject(new Error('document not exists'));
        },
        update(o) {
          if (name !== 'products') return Promise.resolve({ stats: { updated: 1 } });
          const d = S.products.find((x) => x._id === id);
          if (d) {
            Object.keys(o.data).forEach((k) => {
              if (o.data[k] && o.data[k].$remove !== undefined) delete d[k];
              else d[k] = o.data[k];
            });
            updatedDocs.push({ _id: id, data: JSON.parse(JSON.stringify(o.data)) });
            return Promise.resolve({ stats: { updated: 1 } });
          }
          // 🚨 真实 SDK 语义：对不存在文档 update 不抛错、静默返 updated:0（源码 1519）
          return Promise.resolve({ stats: { updated: 0 } });
        }
      };
    }
  };
  return self;
}

const db = { command: _, collection, serverDate: () => ({ $date: 'server' }) };
const cloud = {
  init() {}, database() { return db; },
  getWXContext() { return { OPENID: S.openid }; },
  DYNAMIC_CURRENT_ENV: 'env-x'
};

const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'wx-server-sdk') return cloud;
  return origLoad.apply(this, arguments);
};

const fn = require(path.join(__dirname, '..', 'cloudfunctions', 'importProducts', 'index.js'));

let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✖ ' + label + (extra ? ('  → ' + extra) : '')); }
}
function reset(over) {
  S = Object.assign({
    openid: '', users: [], products: [], configOk: true, catItems: []
  }, over || {});
  addedDocs = [];
  updatedDocs = [];
}
const ADMIN = [{ _openid: 'admin', role: 'admin' }];

// 智慧光迅真实载荷形状（旧版前端：categoryId 空 + categoryName 有值）
function zhRows(over) {
  const base = [
    { brand: '智慧光迅', categoryId: '', categoryName: '电视电话服务器', model: 'ZH30', retailPrice: 3500, wholesalePrice: 2070, dealerPrice: 2400 },
    { brand: '智慧光迅', categoryId: '', categoryName: '电视电话服务器', model: 'ZH50', retailPrice: 4300, wholesalePrice: 2645, dealerPrice: 3020 },
    { brand: '智慧光迅', categoryId: '', categoryName: '电视电话服务器', model: 'ZH130', retailPrice: 5700, wholesalePrice: 3220, dealerPrice: 3700 },
    { brand: '智慧光迅', categoryId: '', categoryName: '电视电话服务器', model: 'ZH200', retailPrice: 6800, wholesalePrice: 3795, dealerPrice: 4380 },
    { brand: '智慧光迅', categoryId: '', categoryName: '电视电话服务器', model: 'ZH350', retailPrice: 8300, wholesalePrice: 4370, dealerPrice: 5250 },
    { brand: '智慧光迅', categoryId: '', categoryName: '电视电话服务器', model: 'ZH500', retailPrice: 12000, wholesalePrice: 6440, dealerPrice: 7800 }
  ];
  return over ? base.map((r) => Object.assign({}, r, over)) : base;
}

(async () => {
  console.log('T1 旧版前端载荷（categoryId 为空 + categoryName 有值）→ 归 UNCAT 桶，绝不丢行');
  reset({ openid: 'admin', users: ADMIN });
  const r1 = await fn.main({ mode: 'add', products: zhRows() });
  ok('6 行全部落库', r1.success === true && r1.added === 6, JSON.stringify({ added: r1.added, skipped: r1.skipped }));
  ok('addedDocs 全部 categoryId=__uncat__', addedDocs.length === 6 && addedDocs.every((d) => d.categoryId === '__uncat__'),
    JSON.stringify(addedDocs.map((d) => d.categoryId)));
  ok('categoryName 原文保留（之后可编辑归回真类别）', addedDocs.every((d) => d.categoryName === '电视电话服务器'));
  ok('warnings 提示已归入未分类', (r1.warnings || []).some((w) => /未分类/.test(w)), JSON.stringify(r1.warnings));
  ok('没有「跳过」类警告', !(r1.warnings || []).some((w) => /跳过/.test(w)), JSON.stringify(r1.warnings));
  ok('三档价格都写入（智慧光迅带全价）', addedDocs.every((d) => d.retailPrice > 0 && d.wholesalePrice > 0 && d.dealerPrice > 0));

  console.log('T2 连类别名都没有的行 → 仍跳过（无法归类的垃圾行）');
  reset({ openid: 'admin', users: ADMIN });
  const r2 = await fn.main({ mode: 'add', products: [{ brand: 'X', categoryId: '', categoryName: '', model: 'M-1' }] });
  ok('0 落库', r2.added === 0 && addedDocs.length === 0);
  ok('警告含「跳过」', (r2.warnings || []).some((w) => /跳过/.test(w)), JSON.stringify(r2.warnings));

  console.log('T3 新版前端载荷（categoryId=__uncat__）→ 原样落库（回归）');
  reset({ openid: 'admin', users: ADMIN });
  const r3 = await fn.main({ mode: 'add', products: zhRows({ categoryId: '__uncat__' }) });
  ok('6 行落库', r3.added === 6, 'added=' + r3.added);
  ok('categoryId 原样', addedDocs.every((d) => d.categoryId === '__uncat__'));

  console.log('T4 已有同型号 + 增加模式 → skipped（幂等回归）');
  reset({ openid: 'admin', users: ADMIN, products: [{ _id: 'p0', model: 'ZH30', brand: '智慧光迅', categoryId: '__uncat__' }] });
  const r4 = await fn.main({ mode: 'add', products: zhRows() });
  ok('ZH30 被跳过、其余 5 行新增', r4.skipped === 1 && r4.added === 5, JSON.stringify({ added: r4.added, skipped: r4.skipped }));

  console.log('T5 云端类别配置读不到 → 兜底照常生效（降级不阻断）');
  reset({ openid: 'admin', users: ADMIN, configOk: false });
  const r5 = await fn.main({ mode: 'add', products: zhRows() });
  ok('配置挂了仍 6 行落库', r5.success === true && r5.added === 6, 'added=' + r5.added);
  ok('仍归 UNCAT 桶', addedDocs.every((d) => d.categoryId === '__uncat__'));

  console.log('T6 覆盖模式 → added=0、updated=N（按型号命中校正）');
  reset({
    openid: 'admin', users: ADMIN,
    products: zhRows().map((p, i) => ({ _id: 'old_' + i, model: p.model, brand: p.brand, categoryId: '', categoryName: '', retailPrice: 1 })),
    catItems: [{ id: 'cat_tv', name: '电视电话服务器' }]
  });
  const r6 = await fn.main({ mode: 'overwrite', products: zhRows({ categoryId: 'cat_tv' }) });
  ok('added=0', r6.added === 0, 'added=' + r6.added);
  ok('updated=6', r6.updated === 6 && updatedDocs.length === 6, JSON.stringify({ updated: r6.updated }));
  ok('覆盖把 categoryId 校正为真类别', updatedDocs.every((u) => u.data.categoryId === 'cat_tv'));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('harness 异常：', e); process.exit(1); });
