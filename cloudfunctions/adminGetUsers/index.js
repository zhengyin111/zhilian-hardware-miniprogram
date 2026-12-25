// cloudfunctions/adminGetUsers/index.js
// 管理员列出用户与授权状态（含按品牌放通的经销商价品牌）。仅管理员可调用。
// 公司名 / 姓名 / 手机号直接可读到（便于管理员检索定位用户），与用户侧实时同步。
// v1.8.64：权限收紧 + 数据范围收敛
//   · 门禁只认平台管理员（users.role === 'admin'），公司管理员不再放通；
//   · 返回范围：
//       平台管理员 / 超管 → 全量用户（管理后台「客户与授权」需要检索全站注册用户）
//       公司管理员（仅当仍被外部调用时）→ 只返回**本公司员工**（公司档案 members / linkedOpenid / ownerOpenid）
//     实现上：只要调用者不是平台管理员，就一律按「本公司员工」过滤，杜绝跨公司看全站手机号。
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

// 双主键取调用者档案（_openid ∪ openid 并集，取最高权限那条）
async function findMe(openid) {
  if (!openid) return null;
  try {
    const [r1, r2] = await Promise.all([
      db.collection('users').where({ _openid: openid }).get(),
      db.collection('users').where({ openid: openid }).get()
    ]);
    const seen = {};
    const docs = [];
    (r1.data || []).concat(r2.data || []).forEach(function (d) {
      if (d && d._id && !seen[d._id]) { seen[d._id] = 1; docs.push(d); }
    });
    const W = { admin: 5, dealer: 4, wholesaler: 3, visitor: 1 };
    let best = null;
    docs.forEach(function (d) { if (!best || (W[d.role] || 0) > (W[best.role] || 0)) best = d; });
    return best;
  } catch (e) { return null; }
}

// 公司管理员（owner / admins）：只用于「返回本公司员工」的收窄，不再放通平台级管理
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}

// 调用者所在公司的员工 openid 集合（owner ∪ admins ∪ members ∪ linkedOpenid）
async function myCompanyStaffSet(openid) {
  const set = {};
  if (!openid) return set;
  try {
    let c = null;
    const r1 = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    c = (r1.data || [])[0] || null;
    if (!c) {
      const r2 = await db.collection('customers').where({ linkedOpenid: openid }).limit(1).get();
      c = (r2.data || [])[0] || null;
    }
    if (!c) {
      const r3 = await db.collection('customers').where({ members: openid }).limit(1).get();
      c = (r3.data || [])[0] || null;
    }
    if (!c) {
      const r4 = await db.collection('customers').where({ admins: openid }).limit(1).get();
      c = (r4.data || [])[0] || null;
    }
    if (!c) return set;
    [].concat(c.ownerOpenid || [], c.linkedOpenid || [], c.admins || [], c.members || []).forEach(function (o) {
      if (o && typeof o === 'string') set[o] = true;
    });
  } catch (e) { /* 读不到公司 = 空集合（安全侧返回 0 条） */ }
  set[openid] = true; // 自己始终在集合内（便于回显）
  return set;
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };

  const me = await findMe(OPENID);
  if (!me) return { success: false, errMsg: '无权限' };
  const isPlatformAdmin = me.role === 'admin';
  const isCompanyAdmin = !isPlatformAdmin && (await isCompanyAdminOpenid(OPENID));
  // v1.8.64：门禁只认平台管理员；公司管理员只保留「看本公司员工」这一种受限读法
  if (!isPlatformAdmin && !isCompanyAdmin) return { success: false, errMsg: '无权限' };

  // 数据范围：平台管理员 = 全量；公司管理员 = 本公司员工
  let scopeStaff = null;
  if (!isPlatformAdmin) {
    scopeStaff = await myCompanyStaffSet(OPENID);
  }

  const users = { data: await fetchAll(db.collection('users'), {
    _openid: true, openid: true, role: true, pricesAuthorized: true, userInfo: true, company: true, realName: true, phone: true, isSuper: true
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
    // v1.8.64：双主键并集取 openid（老档案可能只有业务字段 openid）
    return {
      openid: u._openid || u.openid || '',
      role: u.role || 'visitor',
      wholesale: !!pa.wholesale,
      dealer: !!pa.dealer,
      dealerBrands: pa.dealerBrands || [],
      company: u.company || '',
      name: u.realName || '',
      nickName: (u.userInfo && u.userInfo.nickName) || '',
      phone: u.phone || phoneMap[u._openid] || phoneMap[u.openid] || '',
      isSuper: u.isSuper === true   // v1.6.11：超管标记（仅超管本人可设 / 撤）
    };
  }).filter(function (x) {
    if (!scopeStaff) return true;                 // 平台管理员：全量
    return !!scopeStaff[x.openid];                // 公司管理员：仅本公司员工
  });

  return { success: true, list: list, scoped: !isPlatformAdmin ? 'company' : 'all' };
};
