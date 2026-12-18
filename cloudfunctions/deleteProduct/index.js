// cloudfunctions/deleteProduct/index.js
// 管理员删除商品。支持两种调用：
//  · 单删（兼容旧调用）：event.id —— 删一个商品。
//  · 批量删（多选场景）：event.ids —— 字符串数组，删一批商品。
// 仅管理员；按 openid 查 users.role 校验。
// 删除前先按 _id 取回商品（拿 images），文档 remove 后顺手清掉云存储里的图片，
// 避免「商品没了但图还在」的孤儿文件越积越多。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 只把「长得像文档 _id」的值（24 位 hex）放进 _id 查询分支，
// 否则 tcb 会因 _.in 收到非法 _id 直接抛错，被 catch 吞掉后整批查不到 → 删不掉。
const RE_ID = /^[a-f0-9]{24}$/i;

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

// 按一组 id 取回目标商品文档（拿 _id 用于删除、拿 images 用于清云存储）。
// 前端勾选/删除传上来的 id 来自 getProducts 下发的 `id: p.id || p._id`，
// 可能是：型号字符串（导入数据 id 字段=型号）、也可能就是文档 _id（老数据无 id 字段）。
// 库里型号可能落在 id / model / productName / modelCode / code / sku 任一字段，全列出来兜底。
async function fetchDocs(ids) {
  const docs = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const ors = [
      { id: _.in(chunk) },
      { model: _.in(chunk) },
      { productName: _.in(chunk) },
      { modelCode: _.in(chunk) },
      { code: _.in(chunk) },
      { sku: _.in(chunk) }
    ];
    const realIds = chunk.filter((x) => RE_ID.test(x));
    if (realIds.length) ors.push({ _id: _.in(realIds) });
    try {
      const r = await db.collection('products').where(_.or(ors)).limit(100).get();
      docs.push.apply(docs, (r && r.data) || []);
    } catch (e) {
      // 单批失败不影响其余批次；仍把已拿到的留着
      console.error('[deleteProduct] fetchDocs chunk error:', e && e.message);
    }
  }
  // 去重（同一文档可能同时命中 id 与 model 分支）
  const seen = {};
  const uniq = [];
  docs.forEach((d) => { if (d && d._id && !seen[d._id]) { seen[d._id] = 1; uniq.push(d); } });
  return uniq;
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  let admin = false;
  try { admin = await isAdminOpenid(OPENID); } catch (e) { admin = false; }
  if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };

  // 归一化 id 列表：兼容单删与批量删，去重、上限 200（超过分多次删即可）
  let ids = [];
  if (event && event.id) ids = [String(event.id)];
  else if (event && Array.isArray(event.ids)) ids = event.ids.map((x) => String(x).trim()).filter(Boolean);
  ids = Array.from(new Set(ids)).slice(0, 200);
  if (!ids.length) return { success: false, errMsg: '缺少商品 id' };

  const docs = await fetchDocs(ids);
  const foundIds = docs.map((d) => d._id);

  // 🚨 软删除（v1.4.7）：只置 deletedAt=1 + bump updatedAt + visHidden=1，不真删文档。
  // 原因：增量同步靠 updatedAt 把「删除」传播到客户端本地缓存；真删文档会让客户端永远
  // 不知道某 id 没了，缓存里残留幽灵商品。deletedAt=1 与 visHidden 共用 exists(false) 排除口径。
  let removed = 0;
  for (const id of foundIds) {
    try {
      await db.collection('products').doc(id).update({
        data: { deletedAt: 1, updatedAt: db.serverDate(), visHidden: 1 }
      });
      removed++;
    }
    catch (e) { console.error('[deleteProduct] soft-delete error:', id, e && e.message); }
  }

  // 🚨 软删除后文档仍在，图片引用保留（避免恢复/历史查看时出现破图），故不再清云存储文件。

  // 一个都没删到：返回库里真实字段特征，供前端弹窗诊断（定位「传的 id 与库里对不上」）。
  let diag = null;
  if (removed === 0) {
    try {
      const s = await db.collection('products').where({ deletedAt: _.exists(false) }).limit(1).get();
      const cnt = await db.collection('products').count();
      const sd = s.data[0];
      diag = {
        requestedIds: ids.slice(0, 5),
        total: cnt.total,
        dbSample: sd ? {
          _id: (sd._id || '').slice(0, 8),
          id: sd.id || null,
          model: sd.model || null,
          name: sd.name || null,
          productName: sd.productName || null,
          categoryId: sd.categoryId || null
        } : null
      };
    } catch (e) { console.error('[deleteProduct] diag error:', e && e.message); }
  }

  return {
    success: removed > 0,
    removed: removed,
    requested: ids.length,
    notFound: ids.length - foundIds.length,
    diag: diag
  };
};
