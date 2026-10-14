// cloudfunctions/login/index.js
// 静默登录：写入 users 集合，返回角色与价格授权状态（服务端为唯一可信源）。
// 管理员白名单（云开发环境配置 config.adminWhitelist.openids）内的用户首次登录自动成为管理员。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 读取管理员白名单：云开发环境级配置（config 集合 adminWhitelist 文档的 openids 数组）。
// 列表内的微信号首次登录自动成为管理员；在控制台增删 openid 即时生效。
async function isAdminOpenid(openid) {
  try {
    const res = await db.collection('config').doc('adminWhitelist').get();
    const doc = res.data && res.data[0];
    const list = (doc && doc.openids) || [];
    return Array.isArray(list) && list.indexOf(openid) >= 0;
  } catch (e) {
    return false;
  }
}

// 读取全部商品品牌（供管理员放通「经销商价」时全品牌可见）。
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

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) {
    return {
      openid: '',
      role: 'visitor',
      pricesAuthorized: { wholesale: false, dealer: false },
      registered: false,
      hasAdmin: false,
      dbReady: false
    };
  }

  const usersCol = db.collection('users');
  let res;
  try {
    res = await usersCol.where({ _openid: OPENID }).get();
  } catch (e) {
    const m = String((e && (e.errMsg || e.message)) || '');
    // 数据库尚未初始化（users 集合还不存在）：返回访客态而非抛错，
    // 避免整个登录链路失败导致首页/我的页全部报错。dbReady:false 供前端判断。
    if (/collection.*not exist|DATABASE_COLLECTION_NOT_EXIST/i.test(m)) {
      return {
        openid: OPENID,
        role: 'visitor',
        pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
        userInfo: null,
        registered: false,
        hasAdmin: false,
        dbReady: false
      };
    }
    throw e;
  }
  const existing = res.data[0];
  const inWhitelist = await isAdminOpenid(OPENID);

  let role = existing ? (existing.role || 'visitor') : 'visitor';
  if (inWhitelist) role = 'admin';

  if (!res.data.length) {
    await usersCol.add({
      data: {
        _openid: OPENID,
        role: role,
        pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
        userInfo: null,
        createdAt: db.serverDate()
      }
    });
  } else if (inWhitelist) {
    // 白名单内的管理员：角色 + 全价目权限一并落库，保证即时生效。
    // 关键：必须把 pricesAuthorized 写进 users 文档，否则 getProducts 等云函数
    // 按文档鉴权时只会下发零售价，首页看不到成本价/经销商价。
    // 每次登录都重算 dealerBrands，新导入的品牌也能立即放通。
    const brands = await getAllBrands();
    await usersCol.where({ _openid: OPENID }).update({
      data: {
        role: 'admin',
        pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: brands }
      }
    });
  }

  res = await usersCol.where({ _openid: OPENID }).get();
  const u = res.data[0] || {};
  const pa = u.pricesAuthorized || { wholesale: false, dealer: false, dealerBrands: [] };
  // 上面可能刚建档 / 刚升管理员，这里以最新文档为准重新对齐角色（role 已在上方声明）
  role = u.role || 'visitor';

  // 🚨 角色即权限（兜底，纯加法）：管理员全权限；工程商 = 成本价；经销商 = 成本价 + 经销商价。
  // 为什么必须兜底：价目权限单独存在 users.pricesAuthorized 里，历史数据中确实存在
  // 「只改了 role、没同步 pricesAuthorized」的账号（早期授权页 / 手工改库留下的）。
  // 一旦两者不一致，工程商会被判成无权限 —— 首页挂出「仅看零售价 / 去认证」卡片、
  // 商品卡只剩零售价一档，整个页面看起来和普通访客一样（即"产品列表还是老样子"）。
  // 这里按角色补齐；已授权的权限绝不回收（只做 ||= 式的加法）。
  if (role === 'admin') {
    const brands = await getAllBrands();
    pa.wholesale = true;
    pa.dealer = true;
    pa.dealerBrands = brands;
  } else if (role === 'wholesaler') {
    // 工程商：必然可见成本价
    pa.wholesale = true;
  } else if (role === 'dealer') {
    // 经销商：成本价 + 经销商价
    pa.wholesale = true;
    pa.dealer = true;
    // 已是经销商却没放通任何品牌 → 经销商价一档都看不到，等于没授权，按全品牌兜底。
    // 管理员在授权页勾过品牌时 brands 非空，不会走到这里，按品牌放通的设计不受影响。
    if (!(pa.dealerBrands || []).length) pa.dealerBrands = await getAllBrands();
  }

  // 是否已认证（工程商 / 经销商，或拥有成本价权限）
  const certified = u.role === 'wholesaler' || u.role === 'dealer' || !!pa.wholesale;

  // 系统是否已有管理员：用于前端决定「开通按钮」默认放开还是隐藏。
  let hasAdmin = false;
  try {
    const adminCount = await db.collection('users').where({ role: 'admin' }).count();
    hasAdmin = adminCount.total > 0;
  } catch (e) {
    hasAdmin = false;
  }

  return {
    openid: OPENID,
    role: u.role || 'visitor',
    pricesAuthorized: {
      wholesale: !!pa.wholesale,
      dealer: !!pa.dealer,
      dealerBrands: pa.dealerBrands || []
    },
    userInfo: u.userInfo || null,
    company: u.company || '',
    realName: u.realName || '',
    phone: u.phone || '',   // 微信授权的真实手机号（手机号快速验证写入），后台据此联系客户
    certified,
    wxSynced: !!(u.wxSynced),
    registered: !!u.registered,
    hasAdmin: hasAdmin,
    dbReady: true
  };
};
