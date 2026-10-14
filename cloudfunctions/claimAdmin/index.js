// cloudfunctions/claimAdmin/index.js
// 自助开通管理员：在小程序「我的」页输入开通码即可成为管理员，无需进入云开发控制台。
// 开通码优先级：config.adminWhitelist.claimCode（可在控制台随时改） > 内置 ADMIN_CLAIM_CODE 常量。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 内置默认开通码（部署后可在 config.adminWhitelist.claimCode 覆盖，便于换码而不重传云函数）
const ADMIN_CLAIM_CODE = 'REDACTED_ADMIN_CLAIM_CODE';

async function getClaimCode() {
  try {
    const res = await db.collection('config').doc('adminWhitelist').get();
    const doc = res.data && res.data[0];
    if (doc && doc.claimCode) return doc.claimCode;
  } catch (e) { /* 配置缺失则回退内置码 */ }
  return ADMIN_CLAIM_CODE;
}

// 读取全部商品品牌：管理员天然放通全品牌「经销商价」，不能写空数组（否则看不到经销商价）
async function getAllBrands() {
  try {
    const res = await db.collection('products').field({ brand: true }).limit(1000).get();
    const set = {};
    (res.data || []).forEach((p) => { if (p.brand) set[p.brand] = true; });
    return Object.keys(set);
  } catch (e) {
    return [];
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, msg: '未登录' };

  const code = (event && event.code) || '';
  const expect = await getClaimCode();
  if (code.trim() !== expect) {
    return { ok: false, msg: '开通码不正确' };
  }

  const usersCol = db.collection('users');
  const brands = await getAllBrands();
  const fullAuth = { wholesale: true, dealer: true, dealerBrands: brands };
  const res = await usersCol.where({ _openid: OPENID }).get();
  if (!res.data.length) {
    await usersCol.add({
      data: {
        _openid: OPENID,
        role: 'admin',
        pricesAuthorized: fullAuth,
        userInfo: null,
        createdAt: db.serverDate()
      }
    });
  } else {
    // 同步角色与全权限（含全品牌经销商价），避免管理员掉价目权限
    await usersCol.where({ _openid: OPENID }).update({ data: { role: 'admin', pricesAuthorized: fullAuth } });
  }
  return { ok: true, msg: '已开通管理员' };
};
