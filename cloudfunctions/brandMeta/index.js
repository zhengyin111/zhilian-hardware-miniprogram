// 云函数 brandMeta：产品页「品牌横列」的品牌展示信息（logo 底色 / 一句话简介）
//  · get：所有人可读（横列展示用）。未配置过 = 文档不存在会抛异常（不是返回 null），
//         必须 catch 后返回空数组 —— ⚠️ 空就真的空，前端不再有「内置品牌常量」兜底了。
//  · save：仅管理员。整包覆盖写 config.brands 文档（doc().set() 对不存在的文档自动创建，
//         幂等），改动保存后产品页即刻生效。
//  · deleted：品牌名隐藏名单（字段名保留 deleted 是为了兼容线上旧版本客户端）。
//         🚨 v1.5.35 起前端**不再有品牌常量**，所以它不再用于「压制代码里的数据」；
//         它现在只有一个合法用途：某个品牌名下还有商品、但管理员不想让它在横列/筛选里出现。
//         商品数据本身会把品牌带出来（这是对的），能挡住它的只有这份显式名单。
//         重新新增/改名同名品牌时，save 会自动把它从这里移除（删除可恢复）。
// 数据结构：config 集合 doc('brands') =
//   { items: [{ name, color, intro, logo, logoW, logoH }], deleted: [name...], updatedAt }
// 🚨 v1.5.19：items 增加 logo（云存储 fileID 或 https 图片地址，可空）。
//    logo 只存字符串引用，不把图片内容搬进数据库 —— 单文档上限 1MB，
//    而配置文档是所有用户首页都要读的热点，塞图片等于把首页拖死。
// 🚨 v1.5.20：增加 logoW / logoH（LOGO 原始像素宽高）。首页定高 40rpx，
//    宽度 = 40rpx × (logoW/logoH)，缺这两项就只能按 2:1 硬猜 → 方标两侧留白边。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 管理员判定（与全项目同一口径）：config.adminWhitelist.openids ∪ users.role==='admin'，
// 且 users 必须 _openid / 业务字段 openid **双主键并集**查。
// 🚨 原来只 `where({_openid}).get().data[0]`：漏白名单、漏只有业务 openid 的老档案，
//    结果「明明给了管理员权限却保存不了品牌」，以及 data[0] 撞上非 admin 那条时被拒。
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
  if (!openid || typeof openid !== 'string') return false;
  try {
    const r = await db.collection('config').doc('adminWhitelist').get();
    const d = r && r.data;
    const doc = Array.isArray(d) ? d[0] : d;   // doc().get() 返对象，不是数组
    const list = (doc && doc.openids) || [];
    if (Array.isArray(list) && list.indexOf(openid) >= 0) return true;
  } catch (e) { /* 白名单缺失：继续按 users.role 判 */ }
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  const doc = db.collection('config').doc('brands');

  if (ev.action === 'get') {
    let items = [], deleted = [];
    try {
      const r = await doc.get();
      items = (r.data && r.data.items) || [];
      deleted = (r.data && Array.isArray(r.data.deleted)) ? r.data.deleted.filter(Boolean) : [];
    } catch (e) {
      return { success: true, items: [], deleted: [] };
    }
    // 🚨 v1.5.55：LOGO 在**服务端**换成临时 https 直链再下发。
    //    实锤（2026-11-04 vConsole）：云存储安全规则拒绝客户端读 LOGO 文件——
    //    客户端 getTempFileURL / <image> 直显 fileID 全报 STORAGE_EXCEED_AUTHORITY，
    //    表现为「管理员端有 LOGO、用户端只剩色块」。服务端是管理端身份，不受该规则
    //    限制（任何权限档位都能读）→ 在这里换好链接，前端走普通 https 渲染，稳。
    //    tempFileURL 约 2 小时过期：本 get 每次进首页都会调，每次现换，无过期窗口。
    const ids = items.map(function (m) { return m && m.logo; }).filter(function (s) {
      return typeof s === 'string' && s.indexOf('cloud://') === 0;
    });
    if (ids.length) {
      try {
        const r2 = await cloud.getTempFileURL({ fileIdList: ids });
        const byId = {};
        ((r2 && r2.fileList) || []).forEach(function (f) {
          if (f && f.fileID && f.tempFileURL) byId[f.fileID] = f;
        });
        items = items.map(function (m) {
          if (m && m.logo && byId[m.logo]) {
            return Object.assign({}, m, { logo: byId[m.logo].tempFileURL });
          }
          return m;   // 换链失败（文件被删等）原样下发，前端还有直显 + 失败回退兜底
        });
      } catch (e) { /* 换链整体失败：原样下发 fileID，绝不因 LOGO 阻断品牌配置 */ }
    }
    return { success: true, items: items, deleted: deleted };
  }

  if (ev.action === 'save') {
    if (!OPENID) return { success: false, errMsg: '未登录' };
    let admin = false;
    try { admin = await isAdminOpenid(OPENID); } catch (e) { admin = false; }
    if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
    const raw = Array.isArray(ev.items) ? ev.items : [];
    const seen = {};
    const items = [];
    // LOGO 原始像素宽高（v1.5.20）：首页要「LOGO + 品牌名」并排显示，
    // LOGO 必须定高、按真实比例算宽 —— 否则宽图被压扁或方标两侧留一条大白边。
    // 只接受合理正整数，超范围/缺失一律记 0，前端按 2:1 兜底，绝不写入 NaN。
    const dim = function (v) {
      const n = Math.round(Number(v));
      if (!isFinite(n) || n <= 0 || n > 8000) return 0;
      return n;
    };
    raw.forEach(function (m) {
      const name = String((m && m.name) == null ? '' : m.name).trim().slice(0, 20);
      if (!name || seen[name]) return; // 名称必填、去重（保留首条）
      seen[name] = 1;
      items.push({
        name: name,
        color: /^#[0-9A-Fa-f]{6}$/.test(String((m && m.color) || '')) ? m.color : '#6B7280',
        intro: String((m && m.intro) == null ? '' : m.intro).trim().slice(0, 40),
        // logo 白名单校验：只接受云存储 fileID（cloud://）或 https 直链。
        // 绝不放行 javascript:/data: 之类 —— 这个字段会被前端直接塞进 <image src>。
        logo: (function (v) {
          const s = String(v == null ? '' : v).trim().slice(0, 300);
          if (!s) return '';
          if (!/^(cloud:\/\/|https:\/\/)/.test(s)) return '';
          return s;
        })(m && m.logo),
        // 无 logo 时宽高归零，避免「删了图、尺寸还留着」生成一条永远用不到的脏数据
        logoW: (m && m.logo) ? dim(m.logoW) : 0,
        logoH: (m && m.logo) ? dim(m.logoH) : 0
      });
    });
    // deleted = 隐藏名单：客户端显式传的「不在横列/筛选里出现的品牌」。
    //    只保留「不在当前 items 里」的品牌 —— 重新加回的品牌自动从名单移除，删除才真正可恢复。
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
