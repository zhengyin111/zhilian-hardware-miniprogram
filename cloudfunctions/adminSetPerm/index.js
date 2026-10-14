// cloudfunctions/adminSetPerm/index.js
// 管理员按品牌放通权限：设置角色、成本价（工程商）、经销商价（按品牌）。
// 仅管理员可调用；经销商必然同时可见成本价（wholesale=true）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || me.role !== 'admin') return { success: false, errMsg: '无权限' };

  const { openid, role, wholesale, dealerBrands } = event;
  if (!openid) return { success: false, errMsg: 'openid 必填' };

  const brands = (dealerBrands || []).filter((b) => !!b);
  const dealer = brands.length > 0;
  const pa = {
    wholesale: !!wholesale || dealer, // 经销商必然可见成本价
    dealer,
    dealerBrands: brands
  };
  // ⚠️ 红线：对不存在的文档 update 会「静默 0 行」——界面提示保存成功，权限实际没写进去，
  //    表现为「管理员明明授权了，客户那边看到的还是老样子」，且极难自查。
  //    所以先查再写：无文档则建档后授权；update 后必须校验 stats.updated，未生效直接报错，
  //    绝不让「假成功」骗过管理员。
  const usersCol = db.collection('users');
  const target = (await usersCol.where({ _openid: openid }).get()).data[0];
  if (!target) {
    // 该用户还没登录过小程序（users 里没有记录）：先建档再授权，保证授权即时可生效
    await usersCol.add({
      data: {
        _openid: openid,
        role: role || 'visitor',
        pricesAuthorized: pa,
        userInfo: null,
        createdAt: db.serverDate()
      }
    });
    return { success: true, created: true };
  }
  const st = await usersCol.where({ _openid: openid }).update({
    data: { role: role || 'visitor', pricesAuthorized: pa }
  });
  if (!(st && st.stats && st.stats.updated)) {
    return { success: false, errMsg: '授权未生效（用户记录未更新），请重试' };
  }
  return { success: true };
};
