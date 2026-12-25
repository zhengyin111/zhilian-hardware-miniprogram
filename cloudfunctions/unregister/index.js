// cloudfunctions/unregister/index.js
// 用户自助注销账号：删除自己的 users 文档。
// 效果与管理员在「客户管理」里删除注册用户（customers.deleteUser）完全一致：
//   · 登录账号、价目授权、客户备注一起清除
//   · 已合并的客户档案保留 linkedOpenid（openid 终身不变，重新注册自动接回）
//   · 已下的订单 / 报价单按 openid 独立保存，不受影响
// 与管理员路径的区别：这里只能删「自己」（OPENID），且拦截管理员自助注销以免锁死后台。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };

  // 统计替他保留的档案数（与管理员删除一致，仅用于回显提示）
  let archivesKept = 0;
  try {
    archivesKept = ((await db.collection('customers').where({ linkedOpenid: OPENID }).get()).data || []).length;
  } catch (e) { /* 统计失败不阻断注销 */ }

  // v1.8.64：双主键并集（老档案可能只有业务字段 openid）——管理员保护不能因主键漏查而失效
  let u = null;
  try {
    const [r1, r2] = await Promise.all([
      db.collection('users').where({ _openid: OPENID }).get(),
      db.collection('users').where({ openid: OPENID }).get()
    ]);
    const docs = (r1.data || []).concat(r2.data || []);
    const W = { admin: 5, dealer: 4, wholesaler: 3, visitor: 1 };
    docs.forEach(function (d) { if (d && (!u || (W[d.role] || 0) > (W[u.role] || 0))) u = d; });
  } catch (e) { u = null; }
  // 管理员账号不支持自助注销（避免锁死后台），请在管理后台处理
  if (u && u.role === 'admin') {
    return { success: false, errMsg: '管理员账号不支持自助注销，请在管理后台处理' };
  }
  // 没有用户文档：视为已经注销，幂等返回成功，前端照常回退到未注册态
  if (!u) {
    return { success: true, removed: 0, archivesKept, already: true };
  }

  let rm = await db.collection('users').where({ _openid: OPENID }).remove();
  // 双主键：只带业务字段 openid 的老档案也要注销掉
  try {
    const rm2 = await db.collection('users').where({ openid: OPENID }).remove();
    const n1 = (rm && rm.stats && rm.stats.removed) || 0;
    const n2 = (rm2 && rm2.stats && rm2.stats.removed) || 0;
    rm = { stats: { removed: n1 + n2 } };
  } catch (e) { /* 补删失败不影响主结果 */ }
  if (!(rm && rm.stats && rm.stats.removed)) {
    return { success: false, errMsg: '注销未生效（没有匹配到记录），请重试' };
  }
  return { success: true, removed: rm.stats.removed, archivesKept };
};
