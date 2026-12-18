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
// 判定顺序（任一命中即管理员）：
//   ① config.adminWhitelist.openids 里有这个 openid
//      —— 掉档自救的兜底：role 被任何路径写乱，白名单仍能把他捞回管理员。
//   ② users 集合里 role === 'admin'
//      —— 🚨 必须 _openid ∪ openid **双主键并集**。本项目历史上两套写入路径并存：
//         云函数写的档案带 _openid，早期手工/脚本写的只有业务字段 openid。
//         只查 _openid → 老档案的管理员被判成访客；而且同一人可能两条档案
//         （一条 admin、一条 visitor），必须取「最高」而不是 data[0]。
module.exports = function createGuard(db, opts) {
  // v1.5.99：传 { allowCompanyAdmin: true } 的调用方（shipOrder/productRank/zipImages 等业务函数）
  // 同时放行「公司管理员」（公司创建者或 admins 名单成员）；dbClean 等系统级函数不传参，保持仅平台管理员。
  async function isCompanyAdminOpenid(openid) {
    if (!openid) return false;
    try {
      const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
      if ((a.data || []).length > 0) return true;
      const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
      return (b.data || []).length > 0;
    } catch (e) { return false; }
  }
  return async function isAdminOpenid(openid) {
    if (!openid || typeof openid !== 'string') return false;

    try {
      const r = await db.collection('config').doc('adminWhitelist').get();
      const d = r && r.data;
      // 🚨 doc().get() 返回对象；老代码写 d[0] 恒 undefined → 白名单形同不存在
      const doc = Array.isArray(d) ? d[0] : d;
      const list = (doc && doc.openids) || [];
      if (Array.isArray(list) && list.indexOf(openid) >= 0) return true;
    } catch (e) { /* 白名单缺失/集合未建：继续按 users.role 判 */ }

    try {
      const [a, b] = await Promise.all([
        db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
        db.collection('users').where({ openid: openid }).field({ role: true }).get()
      ]);
      const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
      // 🚨 v1.5.99：命中才提前返回；未命中必须落空继续走公司管理员判定（否则公司创建者永远 false）
      if (hit(a.data) || hit(b.data)) return true;
    } catch (e) { /* 查询失败：继续走公司管理员判定（其内部自带 try/catch，安全侧失败） */ }
    if (opts && opts.allowCompanyAdmin && (await isCompanyAdminOpenid(openid))) return true; // v1.5.99
    return false;   // 白名单 / role / 公司管理员都未命中 = 不放行
  };
};
