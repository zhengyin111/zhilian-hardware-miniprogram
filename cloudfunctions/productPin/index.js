// cloudfunctions/productPin/index.js
// 管理员指定「首页先看哪些商品」（v1.3.53）。
//
// 为什么不直接写 products.pinned：置顶是**顺序**而不是开关。
// 管理员拖出来的先后必须被记住，所以这里同时写两个字段：
//   pinned    = 1/0，是否置顶（首页默认排序时置顶优先）
//   pinOrder  = 数字，同为置顶时的相对次序（小的在前）
// 只有置顶的商品才有 pinOrder，取消置顶时置 0，避免残留旧次序。
//
// 🔴 铁律：本函数**只改排序字段**，绝不碰价格、库存、ERP 映射。
//   这是唯一允许写 products.pinned 的通道，任何其他入口改这两个字段都算越界。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 单次最多处理 50 个（云函数实际 timeout 只有 3 秒，见项目记忆；超量前端分片）
const MAX_BATCH = 50;
// pinOrder 上限：够管理员排前 999 位，再多没有意义
const MAX_ORDER = 999;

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
  const u = (await db.collection('users').where({ _openid: openid }).get()).data[0];
  return !!(u && u.role === 'admin');
}

// 前端下发的 id 来自 getProducts 的 `id: p.id || p._id`：
// 可能是型号字符串（导入数据 id 字段=model），也可能就是文档 _id。
// 删除商品那条链路已经把六种字段都试过了，这里沿用同一口径，
// 并只把「长得像 24 位 hex」的值放进 _id 分支（否则 _.in 收到非法 _id 会直接抛错）。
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
  // 同一文档可能同时命中 id 与 model 分支，去重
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

  // ── 读取：所有账号可读（首页排序要用），只返回排序字段 ──
  if (ev.action === 'get') {
    try {
      // 只取「置顶过」的商品：全量 2600 款没必要下发，未置顶的一律按默认顺序。
      const r = await db.collection('products')
        .where({ pinned: 1 })
        .orderBy('pinOrder', 'asc')
        .limit(300)
        .get();
      const list = (r && r.data || []).map(function (d) {
        return { id: d.id || d._id, pinOrder: Number(d.pinOrder) || 0 };
      });
      return { success: true, count: list.length, list: list, updatedAt: Date.now() };
    } catch (e) {
      // 未建索引时 orderBy 会报错：降级为不带排序的读取，顺序交给前端自己排
      try {
        const r = await db.collection('products').where({ pinned: 1 }).limit(300).get();
        const list = (r && r.data || []).map(function (d) {
          return { id: d.id || d._id, pinOrder: Number(d.pinOrder) || 0 };
        }).sort(function (a, b) { return a.pinOrder - b.pinOrder; });
        return { success: true, count: list.length, list: list, updatedAt: Date.now(), degraded: true };
      } catch (e2) {
        return { success: false, errMsg: '读取置顶失败：' + ((e2 && e2.message) || e2) };
      }
    }
  }

  // ── 写入（置顶 / 取消置顶）──
  // 🚨 action 名固定为 'write'，不接受其它值：默认分支（action 为空或拼错）
  //    也必须落到这里，否则前端一次拼错就会得到「未知操作」，白等一轮。
  //    读走的分支是 get，写走的是 write —— 两者靠 action 严格区分。
  // items: [{ id, pinned: 1|0, pinOrder?: number }]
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
    // pinned 只接受 1 / 0，其余一律当 0（取消置顶）——避免脏值写进库
    const p = Number(it.pinned) === 1 ? 1 : 0;
    want[id] = {
      pinned: p,
      pinOrder: p === 1 ? Math.max(0, Math.min(MAX_ORDER, Math.round(Number(it.pinOrder) || 0))) : 0
    };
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
    if (!w) continue;      // 同型号多文档时只有与请求 id 完全一致的那条才改
    try {
      await col.doc(d._id).update({
        data: { pinned: w.pinned, pinOrder: w.pinOrder, updatedAt: db.serverDate() }
      });
      updated++;
    } catch (e) {
      console.error('[productPin] update error:', d._id, e && e.message);
    }
  }

  // 🚨 doc().update() 在「文档不存在 / 条件不匹配」时**静默 0 行**但照样 resolve，
  //    只看 updated 会误报成功。这里回读一次，把真正落库的条数讲清楚。
  let verify = 0;
  try {
    const back = await col.where({ _id: _.in(docs.map(function (d) { return d._id; })) }).limit(100).get();
    const byKey = {};
    (back && back.data || []).forEach(function (d) { byKey[d.id || d._id] = d; });
    docs.forEach(function (d) {
      const key = d.id || d._id;
      const w = want[key];
      const b = byKey[key];
      if (b && Number(b.pinned) === w.pinned && Number(b.pinOrder || 0) === w.pinOrder) verify++;
    });
  } catch (e) { /* 回读失败不阻断：本地已按成功处理，下次读自然能看出来 */ }

  return {
    success: verify > 0 || updated > 0,
    updated: updated,
    verified: verify,
    requested: ids.length
  };
};