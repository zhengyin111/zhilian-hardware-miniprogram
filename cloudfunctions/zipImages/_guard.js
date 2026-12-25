// _guard.js —— 云函数的「调用者是不是管理员」唯一口径
//
// 为什么单独抽文件：这个判定在 login / claimAdmin / shipOrder / dbClean / zipImages
// 都要用，而项目里已经出现过三种不同写法（有的只查 _openid、有的只认 role、
// 有的把 doc().get() 当数组用恒空）。口径一分裂，就会出现
// 「登录显示管理员、进页面说无权限」或者更糟——「白名单里的人进不去、进得去的人其实是冒充的」。
// 云函数各自独立部署，所以本文件在每个需要的目录里各放一份，内容必须逐字一致。
//
// 用法：
//   const createGuard = require('./_guard');
//   const isAdminOpenid = createGuard(db);
//   if (!(await isAdminOpenid(OPENID))) return { success:false, errMsg:'无权限（仅管理员）' };
//
// v1.8.64：公司管理员（公司创建者 / admins 名单）**不再当作平台管理员**。
//   管理后台门禁只认 users.role === 'admin'（平台管理员 / 超管）。公司管理员的
//   合法能力只有公司页里的成员/邀请/地址簿（customers 的 handleUserCompany 分支）
//   与自己的 ERP 账号（erpApi personal 通道），一律不走这里的平台管理员判定。
//
// 判定顺序：
//   users 集合里 role === 'admin'（v1.5.105 起 adminWhitelist 白名单机制已退役，只有这一条腿）
//   —— 🚨 必须 _openid ∪ openid **双主键并集**。本项目历史上两套写入路径并存：
//      云函数写的档案带 _openid，早期手工/脚本写的只有业务字段 openid。
//      只查 _openid → 老档案的管理员被判成访客；而且同一人可能两条档案
//      （一条 admin、一条 visitor），必须取「最高」而不是 data[0]。
module.exports = function createGuard(db, opts) {
  // opts 仅保留为兼容参数签名；allowCompanyAdmin 已随 v1.8.64 下线（恒不放行公司管理员）
  return async function isAdminOpenid(openid) {
    if (!openid || typeof openid !== 'string') return false;
    try {
      const [a, b] = await Promise.all([
        db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
        db.collection('users').where({ openid: openid }).field({ role: true }).get()
      ]);
      const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
      return hit(a.data) || hit(b.data);
    } catch (e) { return false; /* 查询失败=不放行（安全侧失败） */ }
  };
};
