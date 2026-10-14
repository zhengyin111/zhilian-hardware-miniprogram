// 云函数 brandMeta：产品页「品牌横列」的品牌展示信息（logo 底色 / 一句话简介）
//  · get：所有人可读（横列展示用）。未配置过 = 文档不存在会抛异常（不是返回 null），
//         必须 catch 后返回空数组，前端用内置常量兜底。
//  · save：仅管理员。整包覆盖写 config.brands 文档（doc().set() 对不存在的文档自动创建，
//         幂等），改动保存后产品页即刻生效。
//  · deleted：被管理员删除过的品牌名（含 BRAND_META 常量里的品牌，如 锐捷/胜为）。
//         这些品牌在前端 buildBrands / load 里一律排除，使「删除」真正生效
//         （否则 BRAND_META 常量会被合并逻辑重新加回 → 表现为「删了又出现」）。
// 数据结构：config 集合 doc('brands') = { items: [{ name, color, intro }], deleted: [name...], updatedAt }
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

async function isAdminOpenid(openid) {
  const u = (await db.collection('users').where({ _openid: openid }).get()).data[0];
  return !!(u && u.role === 'admin');
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  const doc = db.collection('config').doc('brands');

  if (ev.action === 'get') {
    try {
      const r = await doc.get();
      const items = (r.data && r.data.items) || [];
      const deleted = (r.data && Array.isArray(r.data.deleted)) ? r.data.deleted.filter(Boolean) : [];
      return { success: true, items: items, deleted: deleted };
    } catch (e) {
      return { success: true, items: [], deleted: [] };
    }
  }

  if (ev.action === 'save') {
    if (!OPENID) return { success: false, errMsg: '未登录' };
    let admin = false;
    try { admin = await isAdminOpenid(OPENID); } catch (e) { admin = false; }
    if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
    const raw = Array.isArray(ev.items) ? ev.items : [];
    const seen = {};
    const items = [];
    raw.forEach(function (m) {
      const name = String((m && m.name) == null ? '' : m.name).trim().slice(0, 20);
      if (!name || seen[name]) return; // 名称必填、去重（保留首条）
      seen[name] = 1;
      items.push({
        name: name,
        color: /^#[0-9A-Fa-f]{6}$/.test(String((m && m.color) || '')) ? m.color : '#6B7280',
        intro: String((m && m.intro) == null ? '' : m.intro).trim().slice(0, 40)
      });
    });
    // 🚨 deleted：客户端显式传的「已删品牌排除列表」（删 BRAND_META 常量品牌时传）。
    //    只保留「不在当前 items 里」的品牌 —— 重新加回的品牌自动从 deleted 移除，删除才真正可恢复。
    const itemNames = {};
    items.forEach(function (m) { itemNames[m.name] = 1; });
    const delSeen = {};
    const deleted = [];
    (Array.isArray(ev.deleted) ? ev.deleted : []).forEach(function (d) {
      const n = String(d || '').trim();
      if (n && !itemNames[n] && !delSeen[n]) { delSeen[n] = 1; deleted.push(n); }
    });
    await doc.set({ data: { items: items, deleted: deleted, updatedAt: Date.now() } });
    return { success: true, count: items.length };
  }

  return { success: false, errMsg: '未知操作' };
};
