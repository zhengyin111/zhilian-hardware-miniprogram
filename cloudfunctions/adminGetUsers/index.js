// cloudfunctions/adminGetUsers/index.js
// 管理员列出用户与授权状态（含按品牌放通的经销商价品牌）。仅管理员可调用。
// 公司名 / 姓名 / 手机号直接可读到（便于管理员检索定位用户），与用户侧实时同步。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// ⚠️ 云函数端单次 get 的上限就是 100 条，写 limit(1000) 不会多拿，只会静默截断。
// 必须分批 skip 取全量，否则用户数一过 100，管理员就找不到排在后面的用户。
async function fetchAll(col, field) {
  const LIMIT = 100;
  const MAX_SKIP = 20000; // 安全阀
  let out = [];
  for (let skip = 0; skip <= MAX_SKIP; skip += LIMIT) {
    const res = await col.field(field).orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
    out = out.concat(res.data);
    if (res.data.length < LIMIT) break;
  }
  return out;
}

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
exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID)))) return { success: false, errMsg: '无权限' };

  const users = { data: await fetchAll(db.collection('users'), {
    _openid: true, role: true, pricesAuthorized: true, userInfo: true, company: true, realName: true, phone: true, isSuper: true
  }) };

  // 手机号主存 users.phone；兼容早期仅在 priceAuth 留号的记录，做一次关联回填
  let phoneMap = {};
  try {
    const auths = await fetchAll(db.collection('priceAuth'), { _openid: true, phone: true });
    auths.forEach((a) => {
      if (a._openid && a.phone && !phoneMap[a._openid]) phoneMap[a._openid] = a.phone;
    });
  } catch (e) { /* priceAuth 不存在时忽略，不影响主流程 */ }

  const list = users.data.map((u) => {
    const pa = u.pricesAuthorized || { wholesale: false, dealer: false, dealerBrands: [] };
    return {
      openid: u._openid,
      role: u.role || 'visitor',
      wholesale: !!pa.wholesale,
      dealer: !!pa.dealer,
      dealerBrands: pa.dealerBrands || [],
      company: u.company || '',
      name: u.realName || '',
      nickName: (u.userInfo && u.userInfo.nickName) || '',
      phone: u.phone || phoneMap[u._openid] || '',
      isSuper: u.isSuper === true   // v1.6.11：超管标记（仅超管本人可设 / 撤）
    };
  });
  return { success: true, list };
};
