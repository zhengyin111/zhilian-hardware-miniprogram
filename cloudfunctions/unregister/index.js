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

  const u = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  // 管理员账号不支持自助注销（避免锁死后台），请在管理后台处理
  if (u && u.role === 'admin') {
    return { success: false, errMsg: '管理员账号不支持自助注销，请在管理后台处理' };
  }
  // 没有用户文档：视为已经注销，幂等返回成功，前端照常回退到未注册态
  if (!u) {
    return { success: true, removed: 0, archivesKept, already: true };
  }

  const rm = await db.collection('users').where({ _openid: OPENID }).remove();
  if (!(rm && rm.stats && rm.stats.removed)) {
    return { success: false, errMsg: '注销未生效（没有匹配到记录），请重试' };
  }
  return { success: true, removed: rm.stats.removed, archivesKept };
};
