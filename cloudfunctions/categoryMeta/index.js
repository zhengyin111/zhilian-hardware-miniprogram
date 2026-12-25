// cloudfunctions/categoryMeta/index.js
// 商品类别（商品管理页左侧边栏）的云端配置：支持管理员新增 / 编辑 / 删除类别。
//  · get：所有人可读。未配置过 → 返回空数组。
//  · save：仅管理员，整包覆盖写 config.categories = { items:[{id,name,icon,brand}], updatedAt }。
// 类别 → 品牌归属：brand 字段显式存储；缺失时按 id 前缀兜底
//   （cat_ruijie_ → 锐捷 / cat_shengwei_ → 胜为），与首页 catBrandById 同口径。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 部署版本标记：前端回读校验时以此确认云端跑的是不是这一版
// （旧版 save 会静默丢弃 deleted，表现为「删除返回成功、刷新又复活」）。
const VER = '2026-10-19.r4';
// 前端虚拟「未分类」桶 id：它是自动归集视图、不是真实类别，永远不得进入 deleted
// （历史版本曾把它写进去，导致 deleted 里混着垃圾 id）。
const UNCAT_ID = '__uncat__';

function brandByPrefix(id) {
  if (/^cat_ruijie_/.test(id)) return '锐捷';
  if (/^cat_shengwei_/.test(id)) return '胜为';
  return '';
}

async function isAdminOpenid(openid) {
  // v1.8.64：公司管理员不再放通平台级管理（只保留公司页的成员/邀请/地址簿管理）
  const u = (await db.collection('users').where({ _openid: openid }).get()).data[0];
  return !!(u && u.role === 'admin');
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  const doc = db.collection('config').doc('categories');

  if (ev.action === 'get') {
    try {
      const r = await doc.get();
      const items = (r.data && r.data.items) || [];
      const deleted = (r.data && Array.isArray(r.data.deleted)) ? r.data.deleted.filter(Boolean) : [];
      return {
        success: true,
        ver: VER,
        updatedAt: (r.data && r.data.updatedAt) || 0,
        items: items.map(function (m) {
          return {
            id: String(m.id || ''),
            name: String(m.name || ''),
            icon: m.icon || '📦',
            brand: m.brand || brandByPrefix(m.id || ''),
            // 🚨 管理员手动排序权重（v1.3.53）：越小越靠前。缺省 0 = 未排过序，
            //    前端按「有 ord 的在前按 ord 升序，无 ord 的按原顺序跟在后面」合并，
            //    老类别没有这个字段也不会被排到最后（不会突然全部乱序）。
            ord: Number(m.ord) || 0
          };
        }),
        // 🚨 deleted：被管理员删除过的类别 id（含历史内置类别 id）。
        //    这些 id 在前端 mergeCats / loadCategories 里一律排除，使「删除」真正生效
        //    （否则常量类别或仍被商品引用的类别会被合并逻辑重新加回来）。
        //    虚拟「未分类」桶 id 一律剔除：它是自动归集视图，不是可删除的类别。
        deleted: deleted.filter(function (d) { return d !== UNCAT_ID; })
      };
    } catch (e) {
      return { success: true, ver: VER, items: [], deleted: [] };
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
      const id = String((m && m.id) == null ? '' : m.id).trim();
      const name = String((m && m.name) == null ? '' : m.name).trim().slice(0, 30);
      if (!id || !name || seen[id]) return; // 主键必填、去重
      seen[id] = 1;
      items.push({
        id: id,
        name: name,
        icon: String((m && m.icon) == null ? '' : m.icon).trim().slice(0, 4) || '📦',
        brand: String((m && m.brand) == null ? '' : m.brand).trim().slice(0, 20) || brandByPrefix(id),
        // 🚨 排序权重（v1.3.53）：管理员拖动后的顺序。存绝对序号（1..N），
        //    前端读回来直接按升序渲染；0/负数=未排过序，按原顺序靠后。
        ord: Math.max(0, Math.min(9999, Math.round(Number(m && m.ord) || 0)))
      });
    });
    // 删除排除列表：去重、去空白、剔除虚拟「未分类」桶 id，
    // 且不能包含当前仍保留的类别 id（防止误删后残留）
    const delSet = {};
    (Array.isArray(ev.deleted) ? ev.deleted : []).forEach(function (d) {
      const id = String(d || '').trim();
      if (id && id !== UNCAT_ID && !seen[id]) delSet[id] = 1;
    });
    const deleted = Object.keys(delSet);
    await doc.set({ data: { items: items, deleted: deleted, updatedAt: Date.now() } });
    // 回显实际落库的 deleted + 版本号：前端据此做「保存后回读校验」，
    // 一眼识别「save 返回成功但 deleted 没落上」（= 云端在跑旧版函数）。
    return { success: true, ver: VER, count: items.length, deleted: deleted };
  }

  return { success: false, errMsg: '未知操作' };
};
