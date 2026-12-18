// cloudfunctions/erpSync/index.js
// 小程序订单 → 管家婆云辉煌 ERP 的「桥」。
//
// 设计原则（重要）：
// 1. 不做实时写单。管家婆没有官方开放 API，实时写入一旦客户/型号对不上就会在 ERP 里产生脏单，
//    且与财务口径绑定，冲销成本极高。所以这里走「管理员确认 → 生成导入文件 → ERP 里导入」。
// 2. ERP 不认型号名，只认内部 ID。所以必须先维护两张映射表：
//    erpCustomers（小程序用户 → ERP 客户 btypeid）、erpGoods（型号 → ERP 商品编号/ptypeid）。
// 3. 所有写操作都「先读后整体 set」，绕开云开发 doc().update() 对不存在文档静默返回 0 行的坑。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const CONFIG_ID = 'erp';

// 导出表头：与管家婆云辉煌「销售订单导入」通用模板对齐。
// ⚠️ 若 ERP 导入时提示列不匹配，只需改这里一处，前端导出会自动跟随。
const HEADERS = [
  '单据编号', '日期', '客户编号', '客户名称', '仓库', '经手人',
  '商品编号', '商品名称', '单位', '数量', '单价', '金额', '备注'
];

function pad2(n) { return String(n).padStart(2, '0'); }

function fmtDate(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

// 公司管理员（v1.5.99）：本人是某公司创建者，或被创建者列入该公司 admins 名单。
// 只放通管理后台（订单/商品/客户/ERP 对接），不改定价档位；dbClean 等系统级功能不放通。
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}
async function resolveIsAdmin(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  try {
    const res = await db.collection('config').doc('adminWhitelist').get();
    const list = (res.data && res.data.openids) || [];
    if (Array.isArray(list) && list.indexOf(openid) >= 0) return true;
  } catch (e) { /* 未创建时忽略 */ }
  try {
    const u = await db.collection('users').where({ _openid: openid }).get();
    return !!(u.data[0] && u.data[0].role === 'admin');
  } catch (e) {
    return false;
  }
}

async function fetchAll(col, field) {
  const LIMIT = 100;
  const MAX_SKIP = 20000;
  let out = [];
  for (let skip = 0; skip <= MAX_SKIP; skip += LIMIT) {
    // 🚨 skip/limit 必须配 orderBy('_id','asc')：不指定排序时云端不保证翻页顺序稳定，
    //    集合一过 100 条就会出现「重复页 / 漏页」——表现为「新写入的映射怎么都查不到」。
    const q = field ? col.field(field) : col;
    const res = await q.orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
    out = out.concat(res.data);
    if (res.data.length < LIMIT) break;
  }
  return out;
}

async function ensureCollection(name) {
  try {
    await db.createCollection(name);
  } catch (e) { /* 已存在会抛错，忽略 */ }
}

async function getConfig() {
  try {
    const r = await db.collection('config').doc(CONFIG_ID).get();
    return r.data || {};
  } catch (e) {
    return {};
  }
}

// 先读后整体覆盖写：update() 对不存在的文档不抛错但返回 0 行，是这个项目踩过的坑
async function putConfig(patch) {
  await ensureCollection('config');
  const cur = await getConfig();
  const next = Object.assign({}, cur, patch);
  delete next._id;
  await db.collection('config').doc(CONFIG_ID).set({ data: next });
  const back = await getConfig();
  return back;
}

// 批量 upsert：有则更新、无则新增
async function upsert(col, keyWhere, patch) {
  const exist = await col.where(keyWhere).get();
  if (exist.data && exist.data.length) {
    await col.doc(exist.data[0]._id).update({ data: patch });
    return 'updated';
  }
  await col.add({ data: Object.assign({}, keyWhere, patch, { createdAt: db.serverDate() }) });
  return 'added';
}

/* ---------------- 客户映射 ↔ 客户档案：状态打通 ---------------- */
// 「客户管理」里给档案绑 ERP 客户 与 「ERP 对接」里给用户配映射，是同一件事的两个入口。
// 不打通关就会出现「客户管理显示已绑定、ERP 对接显示未映射」这种自相矛盾的界面。
// 打通键（按优先级）：linkedOpenid（强）→ company 归一化后完全一致（弱）。
// ⚠️ 只认完全一致，绝不模糊对应：错配一次，以后每张单都开到别人头上。
function normCustKey(s) {
  return String(s == null ? '' : s).trim().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/（/g, '(').replace(/）/g, ')');
}

// 「已绑定 / 已映射」的唯一口径
function erpBoundOf(c) {
  // erpCustomers 映射条目存的是 btypeid（不是 erpBtypeid），两者都要认，
  // 否则只存了 btypeid 的映射会被判成未绑定，分栏与开单守卫失真。
  return !!(c && (c.erpBtypeid || c.btypeid || c.erpCode || c.erpName));
}

async function loadProfiles() {
  try {
    return await fetchAll(db.collection('customers'), {
      company: true, linkedOpenid: true, erpName: true, erpCode: true, erpBtypeid: true
    });
  } catch (e) { return []; }
}

// 找出与某个用户对应的客户档案（强关联优先，其次公司名一致）
function profilesFor(profiles, openid, company) {
  const key = normCustKey(company);
  const strong = profiles.filter((c) => openid && c.linkedOpenid && c.linkedOpenid === openid);
  if (strong.length) return strong;
  if (!key) return [];
  return profiles.filter((c) => normCustKey(c.company) === key);
}

// 用户侧的映射写进去后，同步回客户档案（让客户管理里也显示「已绑定 ERP」）
async function syncProfiles(profiles, openid, company, hit, bind) {
  const targets = profilesFor(profiles, openid, company);
  const wantName = normCustKey(hit.erpName);
  let n = 0;
  for (const c of targets) {
    if (!bind) {
      // 取消映射时只清「正是这条」的档案，免得把别的客户的档案一起抹掉
      const same = (wantName && normCustKey(c.erpName) === wantName) ||
        (!wantName && hit.btypeid && c.erpBtypeid === hit.btypeid);
      if (!same) continue;
    }
    const data = bind
      ? { erpName: hit.erpName || '', erpCode: hit.erpCode || '', erpBtypeid: hit.btypeid || '', updatedAt: db.serverDate() }
      : { erpName: '', erpCode: '', erpBtypeid: '', updatedAt: db.serverDate() };
    try {
      const st = await db.collection('customers').doc(c._id).update({ data: data });
      if (st.stats && st.stats.updated) n++;
    } catch (e) { /* 单条失败不阻断 */ }
  }
  return n;
}

/* ---------------- 各 action ---------------- */

async function actionOverview() {
  const cfg = await getConfig();
  let custCount = 0, goodsCount = 0;
  try { custCount = (await db.collection('erpCustomers').count()).total || 0; } catch (e) { custCount = 0; }
  try { goodsCount = (await db.collection('erpGoods').count()).total || 0; } catch (e) { goodsCount = 0; }
  return { config: cfg, custCount, goodsCount };
}

async function actionSaveConfig(patch) {
  const next = {
    ktypeName: (patch.ktypeName || '').trim(),
    etypeName: (patch.etypeName || '').trim(),
    billPrefix: (patch.billPrefix || '').trim(),
    remark: (patch.remark || '').trim()
  };
  const back = await putConfig(next);
  return { success: true, config: back };
}

// 映射状态筛选：'un' = 只看未映射，'done' = 只看已映射，其余 = 全部。
// ⚠️ 计数（unmapped / mapped）必须在**筛选之前**的全量上算：
//    否则切到「未映射」时「已映射 N」会显示成 0，用户以为映射全丢了。
function byMapped(list, mapped) {
  if (mapped === 'un') return list.filter((x) => !x.mapped);
  if (mapped === 'done') return list.filter((x) => !!x.mapped);
  return list;
}
function countMapped(list) {
  let un = 0, done = 0;
  list.forEach((x) => { if (x.mapped) done++; else un++; });
  return { unmapped: un, mapped: done };
}

// 客户映射：小程序用户（有公司名的优先） × ERP 客户档案
async function actionListCustomers(keyword, mapped) {
  const users = await fetchAll(db.collection('users'), {
    _openid: true, role: true, company: true, realName: true, phone: true, userInfo: true
  });
  let maps = [];
  try { maps = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { maps = []; }
  const mapByOpenid = {};
  maps.forEach((m) => { if (m._openid) mapByOpenid[m._openid] = m; });
  // 客户档案：没有它，「客户管理里已绑定 / 这里显示未映射」就会同时出现。
  // 两边共用同一套字段判定，谁先配好都能立刻在另一边看到。
  const profiles = await loadProfiles();

  const kw = (keyword || '').trim();
  const list = users.map((u) => {
    const m = mapByOpenid[u._openid] || {};
    const selfMapped = erpBoundOf(m);
    // 档案兜底：用户没自己配映射，但客户管理里给同名/关联档案绑过 ERP → 也算已映射
    const prof = profilesFor(profiles, u._openid, u.company)[0] || null;
    const profBound = erpBoundOf(prof);
    const mapped = selfMapped || profBound;
    return {
      openid: u._openid,
      company: u.company || '',
      name: u.realName || '',
      nickName: (u.userInfo && u.userInfo.nickName) || '',
      phone: u.phone || '',
      role: u.role || 'visitor',
      // 自身映射优先，档案兜底（前端输入框里要能看到具体内容才能改）
      erpName: m.erpName || (profBound ? (prof.erpName || '') : ''),
      erpCode: m.erpCode || (profBound ? (prof.erpCode || prof.erpBtypeid || '') : ''),
      mapped: mapped,
      // 来源只用于展示，让管理员知道该去哪边改
      erpFrom: selfMapped ? '' : (profBound ? '客户档案' : ''),
      // 有关联档案但档案没绑 ERP：明确提示，避免管理员以为系统又出问题
      profileHint: (!mapped && prof && !profBound) ? '客户管理中该客户未绑定 ERP' : ''
    };
  }).filter((x) => {
    if (!kw) return true;
    return (x.company + x.name + x.nickName + x.phone + x.erpName).indexOf(kw) >= 0;
  });

  // 有公司名 / 已映射的排前面，方便先配重点客户
  list.sort((a, b) => {
    const sa = (a.mapped ? 0 : 1) + (a.company ? 0 : 1);
    const sb = (b.mapped ? 0 : 1) + (b.company ? 0 : 1);
    return sa - sb;
  });
  const counts = countMapped(list);
  return {
    success: true,
    list: byMapped(list, mapped),
    unmapped: counts.unmapped,
    mapped: counts.mapped
  };
}

async function actionSaveCustomer(p) {
  await ensureCollection('erpCustomers');
  const openid = (p.openid || '').trim();
  if (!openid) return { success: false, errMsg: '缺少 openid' };
  const patch = {
    erpName: (p.erpName || '').trim(),
    erpCode: (p.erpCode || '').trim(),
    updatedAt: db.serverDate()
  };
  // btypeid 只在传了时覆盖：前端这一屏只填名称/编号，不能把导入写进去的 btypeid 抹掉
  if (p.btypeid) patch.btypeid = String(p.btypeid).trim();
  const back0 = (await db.collection('erpCustomers').where({ _openid: openid }).get()).data[0] || {};
  if (!patch.btypeid && back0.btypeid) patch.btypeid = back0.btypeid;
  await upsert(db.collection('erpCustomers'), { _openid: openid }, patch);
  const back = (await db.collection('erpCustomers').where({ _openid: openid }).get()).data[0] || {};
  // 同步到客户档案：客户管理里立刻显示「已绑定 ERP」，两边状态不会再打架
  const profiles = await loadProfiles();
  const synced = await syncProfiles(profiles, openid, p.company || '', {
    erpName: back.erpName || '', erpCode: back.erpCode || '', btypeid: back.btypeid || ''
  }, true);
  return {
    success: true,
    saved: { erpName: back.erpName || '', erpCode: back.erpCode || '' },
    profiles: synced
  };
}

// 取消客户映射：整条记录删掉（而不是把字段清空）。
// 为什么要删而不是清空：映射表就是「有没有这条」即语义，留一条全空的记录会让
// 「已映射计数」与「表里有多少条」对不上，排查时反而更乱。取消后重新保存会再次 add。
async function actionClearCustomer(p) {
  const openid = (p.openid || '').trim();
  if (!openid) return { success: false, errMsg: '缺少 openid' };
  try {
    const r = await db.collection('erpCustomers').where({ _openid: openid }).get();
    if (!r.data || !r.data.length) return { success: true, cleared: 0 };
    // 先记住要清的是什么，删完才能据此判断哪些档案要一起清
    const hit = { erpName: r.data[0].erpName || '', erpCode: r.data[0].erpCode || '', btypeid: r.data[0].btypeid || '' };
    for (const d of r.data) {
      await db.collection('erpCustomers').doc(d._id).remove();
    }
    // 反向同步：客户管理里对应档案也回到「未绑定 ERP」
    const profiles = await loadProfiles();
    const users = (await db.collection('users').where({ _openid: openid }).get()).data || [];
    const company = (users[0] && users[0].company) || '';
    const synced = await syncProfiles(profiles, openid, company, hit, false);
    return { success: true, cleared: r.data.length, profiles: synced };
  } catch (e) {
    return { success: false, errMsg: '取消客户映射失败：' + ((e && e.message) || String(e)) };
  }
}

async function actionClearGoods(p) {
  const model = (p.model || '').trim();
  if (!model) return { success: false, errMsg: '缺少型号' };
  try {
    const r = await db.collection('erpGoods').where({ model: model }).get();
    if (!r.data || !r.data.length) return { success: true, cleared: 0 };
    for (const d of r.data) {
      await db.collection('erpGoods').doc(d._id).remove();
    }
    return { success: true, cleared: r.data.length };
  } catch (e) {
    return { success: false, errMsg: '取消商品映射失败：' + ((e && e.message) || String(e)) };
  }
}

// 商品映射：型号 → ERP 商品编号。型号来源 = products 集合 + 订单里出现过但产品库没有的「孤儿型号」
async function actionListGoods(keyword, mapped, opts) {
  const o = opts || {};
  let products = [];
  try {
    products = await fetchAll(db.collection('products'), { model: true, unit: true, brand: true, categoryName: true });
  } catch (e) { products = []; }

  let maps = [];
  try { maps = await fetchAll(db.collection('erpGoods'), { model: true, erpCode: true, ptypeid: true, matchType: true, unit: true, erpMissing: true }); } catch (e) { maps = []; }
  const mapByModel = {};
  // 映射表自身的统计：与下面「product 视角」的对不上数交叉核对用。
  // 两个数不一致 = 映射表里存了 products 里已不存在的型号（删过商品）或 model 带空白。
  let erpMappedTotal = 0;
  maps.forEach((m) => {
    const key = String((m && m.model) || '').trim();
    if (!key) return;
    mapByModel[key] = m;
    if (m.erpCode || m.ptypeid) erpMappedTotal++;
  });
  const mapOf = function (model) {
    return mapByModel[String(model || '').trim()] || mapByModel[model] || null;
  };

  const byModel = {};
  products.forEach((p) => {
    const model = (p.model || '').trim();
    if (!model || byModel[model]) return;
    const mp = mapOf(model) || {};
    byModel[model] = {
      model: model,
      unit: p.unit || '',
      brand: p.brand || '',
      categoryName: p.categoryName || '',
      orphan: false,
      erpCode: mp.erpCode || '',
      ptypeid: mp.ptypeid || '',
      // 匹配方式：exact 完全一致 / code 编号包含 / name 名称包含 / manual 人工填写。
      // 容差项（code/name）界面要标注出来供人工复核——映射错一次，以后每张单都开错货。
      matchType: mp.matchType || '',
      // 「ERP 无此商品」：同步时已确认管家婆商品档案里没有这个型号。
      // 必须和「没查过」区分开 —— 否则用户永远分不清「还没跑」和「跑了但 ERP 真没有」。
      erpMissing: !!mp.erpMissing
    };
  });

  // 历史订单里出现过、但产品库里查不到的型号：不配映射就永远导不进去，必须显式暴露。
  // 🚨 这一路要扫全量 orders（含 items），是整条链路最重的一段；
  //    商品列表页只要映射状态，不需要孤儿型号 —— 用 opts.noOrphans 跳过，避免撞 3 秒上限。
  let orphanCount = 0;
  if (!o.noOrphans) {
    try {
      const orders = await fetchAll(db.collection('orders'), { items: true });
      orders.forEach((o2) => {
        (o2.items || []).forEach((it) => {
          const model = (it.model || '').trim();
          if (!model || byModel[model]) return;
          const mp = mapOf(model) || {};
          byModel[model] = {
            model: model, unit: it.unit || '', brand: '', categoryName: '', orphan: true,
            erpCode: mp.erpCode || '',
            ptypeid: mp.ptypeid || '',
            matchType: mp.matchType || ''
          };
        });
      });
    } catch (e) { /* orders 不存在时忽略 */ }
  }

  const kw = (keyword || '').trim();
  let list = Object.keys(byModel).map((k) => {
    const g = byModel[k];
    return Object.assign({}, g, { mapped: !!(g.erpCode || g.ptypeid) });
  }).filter((x) => {
    if (!kw) return true;
    return (x.model + x.brand + x.categoryName + x.erpCode).indexOf(kw) >= 0;
  });

  list.forEach((x) => { if (x.orphan) orphanCount++; });
  const counts = countMapped(list);
  // 未映射 / 孤儿型号排前面
  list.sort((a, b) => {
    const sa = (a.mapped ? 0 : 1) + (a.orphan ? -1 : 0);
    const sb = (b.mapped ? 0 : 1) + (b.orphan ? -1 : 0);
    return sb - sa;
  });
  return {
    success: true,
    list: byMapped(list, mapped),
    orphanCount,
    unmapped: counts.unmapped,
    mapped: counts.mapped,
    // 映射表自身的口径（不依赖 products join）：与 counts 交叉核对，
    // 两者差得多 = 映射表里存了已删商品的型号，或 model 带了空白字符。
    erpMappedTotal: erpMappedTotal,
    erpGoodsTotal: Object.keys(mapByModel).length,
    productsTotal: products.length
  };
}

// 🚨 轻量映射表（2026-10-19）：只读 erpGoods，一个投影字段集。
// 为什么单独开一个 action：原来商品列表 / 商品编辑页都调 listGoods，而 listGoods 要
// fetchAll(products) + fetchAll(erpGoods) + fetchAll(orders) 三段全表扫描——
// products 2000+ 条要翻 20+ 页、orders 还在长，**实测超过 callFunction 约 3 秒的客户端硬上限**。
// 前端 safe() 又把失败吞成 null → mapped 一律算 0 → 界面永远「全部未映射」，
// 而且不报错：管理员点多少次批量映射，看到的未映射数都不动（这正是用户报的现象）。
// 现在：映射状态只读映射表本身（100~2000 条、投影后几十字节/条），毫秒级；
// 与 products 的 join 交给前端（它本来就持有全量商品列表）。
async function actionListGoodsMap() {
  let maps = [];
  try {
    maps = await fetchAll(db.collection('erpGoods'), {
      model: true, erpCode: true, ptypeid: true, matchType: true, unit: true, erpMissing: true
    });
  } catch (e) {
    // 读不出来必须显式失败：绝不能让前端把它当成「一条映射都没有」
    return { success: false, errMsg: '读取商品映射表失败：' + ((e && e.message) || String(e)) };
  }
  const out = {};
  let mapped = 0;
  let missing = 0;
  maps.forEach((m) => {
    const model = String((m && m.model) || '').trim();
    if (!model) return;
    const hit = !!(m.erpCode || m.ptypeid);
    if (hit) mapped++;
    else if (m.erpMissing) missing++;
    out[model] = {
      erpCode: m.erpCode || '', ptypeid: m.ptypeid || '',
      matchType: m.matchType || '', unit: m.unit || '', mapped: hit,
      // 已确认「管家婆没有这个商品」：前端要能和「没查过」区分开
      erpMissing: !hit && !!m.erpMissing
    };
  });
  const total = Object.keys(out).length;
  return { success: true, maps: out, total: total, mapped: mapped, missing: missing, unmapped: total - mapped - missing };
}

async function actionSaveGoods(p) {
  await ensureCollection('erpGoods');
  const model = (p.model || '').trim();
  if (!model) return { success: false, errMsg: '缺少型号' };
  const patch = {
    erpCode: (p.erpCode || '').trim(),
    ptypeid: (p.ptypeid || '').trim(),
    unit: (p.unit || '').trim(),
    // 人工保存的映射记为 manual：与批量同步的 exact/code/name 区分开，界面可分别复核
    matchType: 'manual',
    updatedAt: db.serverDate()
  };
  await upsert(db.collection('erpGoods'), { model: model }, patch);
  const back = (await db.collection('erpGoods').where({ model: model }).get()).data[0] || {};
  return { success: true, saved: { erpCode: back.erpCode || '', ptypeid: back.ptypeid || '' } };
}

// ⚠️ 这里曾经有 actionFillGoodsByModel：把「型号本身」当成 ERP 商品编号批量瞎填。
// 已删除。原因：它是**模糊对应**——型号与 ERP 编号差一个字符也会被固化成错的映射，
// 之后每次开单都按错编号开错货，而且错得很安静（ERP 单据照样生成）。
// 现在商品映射一键导入走 erpApi 的 syncGoods：去管家婆查档案，完全一致才写。

// 待同步订单：算出每单「能不能导」以及「缺什么」
async function loadPending() {
  const cfg = await getConfig();
  let maps = [];
  try { maps = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { maps = []; }
  const custByOpenid = {};
  maps.forEach((m) => { if (m._openid) custByOpenid[m._openid] = m; });

  let goods = [];
  try { goods = await fetchAll(db.collection('erpGoods'), {}); } catch (e) { goods = []; }
  const goodsByModel = {};
  goods.forEach((g) => { if (g.model) goodsByModel[g.model] = g; });

  let orders = [];
  try { orders = await fetchAll(db.collection('orders'), {}); } catch (e) { orders = []; }

  const pending = [];
  const synced = [];
  orders.forEach((o) => {
    const cust = custByOpenid[o._openid] || {};
    const items = o.items || [];
    const missing = [];
    if (!cust.erpName && !cust.erpCode) missing.push('未绑定ERP客户');
    const models = [];
    items.forEach((it) => {
      const model = (it.model || '').trim();
      if (models.indexOf(model) >= 0) return;
      models.push(model);
      const g = goodsByModel[model];
      if (!g || (!g.erpCode && !g.ptypeid)) missing.push('型号未映射：' + (model || '空'));
    });
    const row = {
      orderId: o._id,
      orderNo: o.orderNo || '',
      status: o.status || 'pending',
      statusText: o.status === 'shipped' ? '已发货' : '待发货',
      total: o.total || 0,
      itemCount: items.length,
      date: fmtDate(o.createdAt),
      custName: cust.erpName || '',
      custCode: cust.erpCode || '',
      company: cust.erpName || '',
      ready: missing.length === 0,
      missingText: missing.join('；'),
      erpBillNo: o.erpBillNo || '',
      erpError: o.erpError || '',
      // 直连模式下真正的准则是「ERP 里能不能查到客户和商品」，不再依赖手工映射
      apiReady: !!cust.erpName,
      // 只有管理员显式覆盖了经手人时才记下来；正常情况经手人来自客户档案，
      // 不该在这里显示成"结算经手人"，否则会让人误以为它固定成了某个人
      erpHandlerOverride: o.erpHandlerName || ''
    };
    if (o.erpStatus === 'synced') synced.push(row);
    else pending.push(row);
  });
  pending.sort((a, b) => (a.date < b.date ? 1 : -1));
  synced.sort((a, b) => (a.date < b.date ? 1 : -1));
  return { cfg, custByOpenid, goodsByModel, pending, synced, orders };
}

async function actionListPending() {
  const r = await loadPending();
  return {
    success: true,
    pending: r.pending,
    synced: r.synced,
    readyCount: r.pending.filter((x) => x.ready).length,
    blockCount: r.pending.filter((x) => !x.ready).length
  };
}

// 生成导入表：一商品一行，同单号多行 = 同一张 ERP 单据
async function actionBuildExport(orderIds) {
  const r = await loadPending();
  const ids = (orderIds || []).slice();
  const chosen = r.orders.filter((o) => ids.indexOf(o._id) >= 0);
  if (!chosen.length) return { success: false, errMsg: '没有选中订单' };

  const cfg = r.cfg || {};
  const aoa = [HEADERS.slice()];
  const warnings = [];
  let rowCount = 0;

  chosen.forEach((o) => {
    const cust = r.custByOpenid[o._openid] || {};
    const billNo = (cfg.billPrefix || '') + (o.orderNo || '');
    (o.items || []).forEach((it) => {
      const model = (it.model || '').trim();
      const g = r.goodsByModel[model] || {};
      const qty = Number(it.quantity) || 0;
      const price = Number(it.unitPrice) || 0;
      const amount = Math.round(price * qty * 100) / 100;
      if (!cust.erpName && !cust.erpCode) warnings.push((o.orderNo || '') + '：客户未映射');
      if (!g.erpCode && !g.ptypeid) warnings.push((o.orderNo || '') + '：型号未映射 ' + model);
      aoa.push([
        billNo,
        fmtDate(o.createdAt),
        cust.erpCode || '',
        cust.erpName || '',
        cfg.ktypeName || '',
        cfg.etypeName || '',
        g.erpCode || g.ptypeid || model,
        model,
        it.unit || '',
        qty,
        price,
        amount,
        (cfg.remark ? cfg.remark + ' ' : '') + '小程序订单 ' + (o.orderNo || '')
      ]);
      rowCount++;
    });
  });

  return {
    success: true,
    headers: HEADERS.slice(),
    aoa,
    rowCount,
    billCount: chosen.length,
    warnings: warnings.slice(0, 10),
    fileName: 'ERP销售订单_' + fmtDate(new Date()) + '.xlsx'
  };
}

// 导入完成后回填：标记已同步（可带 ERP 单号）
async function actionMarkSynced(p) {
  const ids = (p.orderIds || []).slice();
  if (!ids.length) return { success: false, errMsg: '没有选中订单' };
  const data = { erpStatus: 'synced', erpSyncedAt: db.serverDate() };
  if (p.erpBillNo) data.erpBillNo = String(p.erpBillNo).trim();
  const res = await db.collection('orders').where({ _id: _.in(ids) }).update({ data });
  return { success: true, updated: res.stats && res.stats.updated };
}

// 直连开单失败时把原因回写订单，管理员在列表里能看到并一键重试
async function actionMarkError(p) {
  const id = (p.orderId || '').trim();
  if (!id) return { success: false, errMsg: '缺少 orderId' };
  await db.collection('orders').doc(id).update({
    data: { erpStatus: 'failed', erpError: (p.errMsg || '').slice(0, 200), erpSyncedAt: db.serverDate() }
  });
  return { success: true };
}

// 撤销同步标记（导错了要重来）
async function actionUnmark(p) {
  const ids = (p.orderIds || []).slice();
  if (!ids.length) return { success: false, errMsg: '没有选中订单' };
  const res = await db.collection('orders').where({ _id: _.in(ids) }).update({
    data: { erpStatus: '', erpBillNo: '', erpSyncedAt: null }
  });
  return { success: true, updated: res.stats && res.stats.updated };
}

/* ---------------- 存量补写：客户档案 ERP 绑定 ↔ erpCustomers 映射 对齐 ---------------- */
// 史前「先绑 ERP 再合并注册用户」的客户，旧逻辑没把绑定同步到另一边，导致一边有、另一边缺，
// 表现就是「绑定了却开不了单 / 拉不到 ERP 公司名」。新合并/新绑已自动双写，这里只补存量。
//
// 口径：
//   · 档案绑定 = erpBtypeid || erpName || erpCode（erpBoundOf 同口径）
//   · 映射绑定 = erpCustomers[_openid] 的 btypeid || erpName || erpCode
// 只补「一边有、另一边缺」的：档案有→写映射；映射有→写档案。
// ⚠️ 绝不覆盖「两边都有但不一致」的冲突（可能是真对应错了，交人工判断），只报不动。
// dryRun=true 只统计不动手；false 才写，且写后回读校验。幂等：中断可重跑。
async function actionBackfillBindings(dryRun) {
  const profiles = await fetchAll(db.collection('customers'), {
    company: true, linkedOpenid: true, erpName: true, erpCode: true, erpBtypeid: true
  });
  let maps = [];
  try { maps = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { maps = []; }
  const mapByOpenid = {};
  maps.forEach((m) => { if (m._openid) mapByOpenid[m._openid] = m; });

  const toMap = [];     // 档案有绑定、映射缺 → 写 erpCustomers
  const toArchive = []; // 映射有绑定、档案缺 → 写客户档案
  const conflicts = []; // 两边都有但不一致 → 只报不动
  const noLink = [];    // 档案有绑定但无 linkedOpenid → 无法写映射，跳过
  const label = (c) => (c.company || '') + (c.name ? ' · ' + c.name : '');

  for (const c of profiles) {
    const ab = { b: c.erpBtypeid || '', n: c.erpName || '', code: c.erpCode || '' };
    const abBound = !!(ab.b || ab.n || ab.code);
    if (!c.linkedOpenid) {
      if (abBound) noLink.push(label(c));
      continue; // 没关联用户就不存在 erpCustomers 这一侧
    }
    const m = mapByOpenid[c.linkedOpenid] || null;
    const mbBound = m ? erpBoundOf(m) : false;
    const mb = m ? { b: m.btypeid || '', n: m.erpName || '', code: m.erpCode || '' } : null;
    if (abBound && !mbBound) {
      toMap.push({ customerId: c._id, openid: c.linkedOpenid, company: label(c), src: ab });
    } else if (!abBound && mbBound) {
      toArchive.push({ customerId: c._id, openid: c.linkedOpenid, company: label(c), src: mb });
    } else if (abBound && mbBound) {
      if (!(ab.b === mb.b && ab.n === mb.n && ab.code === mb.code)) {
        conflicts.push({ customerId: c._id, openid: c.linkedOpenid, company: label(c), archive: ab, map: mb });
      }
    }
  }

  if (dryRun) {
    return {
      success: true, dryRun: true,
      scanned: profiles.length,
      toMap: toMap.length, toArchive: toArchive.length,
      conflicts: conflicts.length, noLink: noLink.length,
      preview: {
        toMap: toMap.slice(0, 20),
        toArchive: toArchive.slice(0, 20),
        conflicts: conflicts.slice(0, 20).map((x) => ({ company: x.company, archive: x.archive, map: x.map })),
        noLink: noLink.slice(0, 20)
      }
    };
  }

  // 真实写入：分批并发（每批 10），避免云函数 3s 超时；幂等，中断可重跑补齐。
  const written = { map: 0, archive: 0, failed: 0 };
  const runBatch = async (items, kind) => {
    for (let i = 0; i < items.length; i += 10) {
      const batch = items.slice(i, i + 10);
      await Promise.all(batch.map(async (it) => {
        try {
          if (kind === 'map') {
            const patch = { erpName: it.src.n, erpCode: it.src.code, btypeid: it.src.b, updatedAt: db.serverDate() };
            await upsert(db.collection('erpCustomers'), { _openid: it.openid }, patch);
          } else {
            const data = { erpName: it.src.n, erpCode: it.src.code, erpBtypeid: it.src.b, updatedAt: db.serverDate() };
            const st = await db.collection('customers').doc(it.customerId).update({ data });
            if (!(st.stats && st.stats.updated)) { written.failed++; return; }
          }
          written[kind]++;
        } catch (e) { written.failed++; }
      }));
    }
  };
  await runBatch(toMap, 'map');
  await runBatch(toArchive, 'archive');

  // 写后回读校验：重算一遍，确认补写已生效、没有新增不一致
  const p2 = await fetchAll(db.collection('customers'), {
    company: true, linkedOpenid: true, erpName: true, erpCode: true, erpBtypeid: true
  });
  const m2 = await fetchAll(db.collection('erpCustomers'), {});
  const m2by = {};
  m2.forEach((x) => { if (x._openid) m2by[x._openid] = x; });
  let residualMissing = 0, residualConflict = 0;
  for (const c of p2) {
    if (!c.linkedOpenid) continue;
    const ab = !!(c.erpBtypeid || c.erpName || c.erpCode);
    const m = m2by[c.linkedOpenid] || null;
    const mb = m ? erpBoundOf(m) : false;
    if (ab && !mb) residualMissing++;
    else if (!ab && mb) residualMissing++;
    else if (ab && mb) {
      const mbk = m ? { b: m.btypeid || '', n: m.erpName || '', code: m.erpCode || '' } : null;
      if (!(c.erpBtypeid === mbk.b && c.erpName === mbk.n && c.erpCode === mbk.code)) residualConflict++;
    }
  }

  return {
    success: true, dryRun: false,
    scanned: profiles.length,
    writtenMap: written.map, writtenArchive: written.archive, failed: written.failed,
    conflicts: conflicts.length,
    residualMissing, residualConflict
  };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  if (!OPENID) return { success: false, errMsg: '未获取到 openid' };
  const isAdmin = await resolveIsAdmin(OPENID);
  if (!isAdmin) return { success: false, errMsg: '无权限（仅管理员）' };

  try {
    switch (ev.action) {
      case 'overview': return Object.assign({ success: true }, await actionOverview());
      case 'saveConfig': return await actionSaveConfig(ev);
      case 'listCustomers': return await actionListCustomers(ev.keyword, ev.mapped);
      case 'saveCustomer': return await actionSaveCustomer(ev);
      case 'clearCustomer': return await actionClearCustomer(ev);
      case 'listGoods': return { success: false, errMsg: 'listGoods 已下线：请改用 listGoodsMap（只读 erpGoods，毫秒级，避免全表扫描撞 3 秒上限）' };
      case 'listGoodsMap': return await actionListGoodsMap();
      case 'saveGoods': return await actionSaveGoods(ev);
      case 'clearGoods': return await actionClearGoods(ev);
      // 商品映射一键导入已迁到 erpApi 的 syncGoods（只写完全一致的映射）。
      // 这里保留这个 action 是为了兼容旧版本的客户端，但明确拒绝执行，
      // 免得有人在旧包上点了以后又把型号瞎填成 ERP 编号。
      case 'fillGoodsByModel': return {
        success: false,
        errMsg: '批量瞎填已下线：商品映射请用「一键导入」（按型号去管家婆精确匹配）'
      };
      case 'listPending': return await actionListPending();
      case 'backfillBindings': return await actionBackfillBindings(ev.dryRun);
      case 'buildExport': return await actionBuildExport(ev.orderIds);
      case 'markSynced': return await actionMarkSynced(ev);
      case 'unmark': return await actionUnmark(ev);
      case 'markError': return await actionMarkError(ev);
      default: return { success: false, errMsg: '未知操作：' + ev.action };
    }
  } catch (e) {
    return { success: false, errMsg: (e && e.message) || String(e) };
  }
};
