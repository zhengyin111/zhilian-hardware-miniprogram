// cloudfunctions/productVisibility/index.js
// 管理员在用户端隐藏/显示商品（v1.3.54）。
//
// 典型用法：ERP 同步后仍有大量商品没映射到管家婆编号，用户端不该看到它们
// （下单会开不出货）。管理员一键把这些「未映射商品」隐藏，用户端立即消失，
// 但管理员自己仍全量可见（要留排查入口），随时可恢复。
//
// 🔴 铁律：本函数**只改 visHidden 一个字段**，绝不碰价格、库存、ERP 映射、置顶。
//   它与 productPin（只写排序字段）是两条互不越界的通道：
//   「藏起来」和「往前排」是两回事，绝不能互相连带。
//
// 为什么不是「全局开关 + 云端算未映射」：
//   getProducts 只有 3 秒预算，再拉 1890 条 ERP 索引做匹配会直接超时；
//   所以隐藏名单必须物化成商品文档上的标记，getProducts 一次 neq 就能过滤掉。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 单次最多 50 个（云函数实际 timeout 只有 3 秒，见项目记忆；超量前端分片）
const MAX_BATCH = 50;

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
async function isAdminOpenid(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  // v1.6.11：平台管理员档不再等于超管 —— 商品隐藏等全局操作只给超管
  if (!openid) return false;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(openid) >= 0) return true;
  } catch (e) {}
  try {
    const rs = await db.collection('users').where({ _openid: openid }).field({ isSuper: true, role: true }).get();
    if ((rs.data || []).some(function (u) { return u && u.isSuper === true; })) return true;
  } catch (e) { /* 继续兜底 */ }
  // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底：role==='admin' 视为超管
  try {
    try {
      const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
      if (pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0) return false;
    } catch (e2) {}
    const su = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
    if (su && (su.data || []).length > 0) return false;
    // v1.6.19：只有整个系统唯一 admin 才兜底成超管
    const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
    const ids = (allA.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
    if (ids.length === 1) return ids[0] === openid;
    if (ids.indexOf(openid) < 0) return false;
    // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）
    return false;
  } catch (e3) { return false; }
}

// 与 productPin 同一套 id 解析：前端下发的 id 可能是型号串，也可能是文档 _id。
const RE_ID = /^[a-f0-9]{24}$/i;
async function resolveDocs(ids) {
  const docs = [];
  const ors = [
    { id: _.in(ids) },
    { model: _.in(ids) },
    { productName: _.in(ids) },
    { modelCode: _.in(ids) },
    { code: _.in(ids) },
    { sku: _.in(ids) }
  ];
  const realIds = ids.filter(function (x) { return RE_ID.test(x); });
  if (realIds.length) ors.push({ _id: _.in(realIds) });
  const r = await db.collection('products').where(_.or(ors)).limit(100).get();
  (r && r.data || []).forEach(function (d) { if (d && d._id) docs.push(d); });
  const seen = {};
  return docs.filter(function (d) { if (seen[d._id]) return false; seen[d._id] = 1; return true; });
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  let admin = false;
  try { admin = await isAdminOpenid(OPENID); } catch (e) { admin = false; }
  if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };

  const ev = event || {};

  // ── 读取：只有管理员需要（管理页要显示「已隐藏 N 款」并支持恢复）──
  if (ev.action === 'get') {
    try {
      const r = await db.collection('products').where({ visHidden: 1 }).limit(300).get();
      const list = (r && r.data || []).map(function (d) {
        return { id: d.id || d._id, model: d.model || '' };
      });
      return { success: true, count: list.length, list: list, updatedAt: Date.now() };
    } catch (e) {
      return { success: false, errMsg: '读取隐藏清单失败：' + ((e && e.message) || e) };
    }
  }

  // ── 写入：items: [{ id, visHidden: 1|0 }] ──
  // 🚨 action 名固定为 'write'，不接受其它值：默认分支也必须落到这里，
  //    否则前端一次拼错就得到「未知操作」，白等一轮。
  const items = Array.isArray(ev.items) ? ev.items : [];
  if (!items.length) return { success: false, errMsg: '缺少商品 id' };
  if (items.length > MAX_BATCH) {
    return { success: false, errMsg: '单次最多 ' + MAX_BATCH + ' 个，请分批提交' };
  }

  const ids = [];
  const want = {};
  items.forEach(function (it) {
    const id = String((it && it.id) == null ? '' : it.id).trim();
    if (!id) return;
    ids.push(id);
    // 只认 1，其余一律当 0（显示）—— 避免脏值写进库
    want[id] = { visHidden: Number(it.visHidden) === 1 ? 1 : 0 };
  });
  if (!ids.length) return { success: false, errMsg: '缺少商品 id' };

  let docs;
  try { docs = await resolveDocs(Array.from(new Set(ids))); }
  catch (e) { return { success: false, errMsg: '查找商品失败：' + ((e && e.message) || e) }; }
  if (!docs.length) {
    return { success: false, errMsg: '没有匹配到商品（' + ids.slice(0, 3).join('、') + '…）', diag: { requested: ids.slice(0, 5) } };
  }

  const col = db.collection('products');
  let updated = 0;
  for (const d of docs) {
    const key = d.id || d._id;
    const w = want[key];
    if (!w) continue;   // 同型号多文档时只有与请求 id 完全一致的那条才改
    try {
      // 🔴 data 里只有 visHidden 与 updatedAt：多写一个字段就是越界。
      await col.doc(d._id).update({
        data: { visHidden: w.visHidden, updatedAt: db.serverDate() }
      });
      updated++;
    } catch (e) {
      console.error('[productVisibility] update error:', d._id, e && e.message);
    }
  }

  // 🚨 doc().update() 在「文档不存在 / 条件不匹配」时静默 0 行但照样 resolve，
  //    只看 updated 会误报成功。回读校验，把真正落库的条数讲清楚。
  let verify = 0;
  try {
    const back = await col.where({ _id: _.in(docs.map(function (d) { return d._id; })) }).limit(100).get();
    const byKey = {};
    (back && back.data || []).forEach(function (d) { byKey[d.id || d._id] = d; });
    docs.forEach(function (d) {
      const key = d.id || d._id;
      const w = want[key];
      const b = byKey[key];
      // isFinite 先判：Number(undefined)=NaN，NaN 参与比较恒 false，
      // 只写 `b && Number(b.visHidden) === w.visHidden` 会把「字段不存在」判成通过。
      if (b && isFinite(Number(b.visHidden)) && Number(b.visHidden) === w.visHidden) verify++;
    });
  } catch (e) { /* 回读失败不阻断：下次读自然能看出来 */ }

  return {
    success: verify > 0 || updated > 0,
    updated: updated,
    verified: verify,
    requested: ids.length
  };
};
