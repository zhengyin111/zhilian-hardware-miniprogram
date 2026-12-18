// cloudfunctions/login/index.js
// 静默登录：写入 users 集合，返回角色与价格授权状态（服务端为唯一可信源）。
// 管理员白名单（云开发环境配置 config.adminWhitelist.openids）内的用户，每次登录都校准为管理员。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 🚨 角色优先级（2026-11-03 故障根因之一）
// 同一个 openid 名下**可能有多条档案**：历史写入路径只存了业务字段 openid（没有 _openid），
// 或者某个云函数在「按 _openid 查不到」时顺手 add 了一条新档案。
// 一旦出现重复档案，登录若取到那条 visitor，管理员就「变成访客」了。
// 因此：身份一律取「权限最高的那条」，且**只升不降**。
const ROLE_WEIGHT = { admin: 5, dealer: 4, wholesaler: 3, visitor: 1 };
function weightOf(role) { return ROLE_WEIGHT[role] || 0; }

// 读管理员白名单。
// 🚨 doc('xxx').get() 返回的是 { data: {…} }（**对象**，不是数组）。
//    历史代码写 `res.data && res.data[0]` → 恒为 undefined → 白名单永远读成空数组，
//    等于白名单机制完全失效：管理员一旦掉档就再也升不回来。
//    这里两种形态都兼容（对象 / 数组），避免以后 SDK 行为变化再踩一次。
async function isAdminOpenid(openid) {
  try {
    const res = await db.collection('config').doc('adminWhitelist').get();
    const d = res && res.data;
    const doc = Array.isArray(d) ? d[0] : d;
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

function visitorPayload(openid) {
  return {
    openid: openid || '',
    role: 'visitor',
    pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
    userInfo: null,
    company: '',
    realName: '',
    phone: '',
    hideDealerPrice: false,
    showStock: false,
    companyAdmin: false,
    certified: false,
    wxSynced: false,
    registered: false,
    hasAdmin: false,
    dbReady: true
  };
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return Object.assign(visitorPayload(''), { dbReady: false });

  const usersCol = db.collection('users');
  let docs = [];
  try {
    // 🚨 必须取**并集**，不能「_openid 查到就不用再查 openid」：
    //    历史上有两条写入路径 —— 云函数写的档案带 _openid，早期手工/脚本写的只有业务字段 openid。
    //    同一个微信号因此可能有两条档案：老的是 admin（只有 openid），新的是 visitor（有 _openid）。
    //    老代码只要 _openid 查到新的那条，就再也不看老档案 → 管理员「变成访客」；
    //    而新的那条没有 registered 字段 → 用户「每次重进都要重新注册登录」。
    //    并集后由下面的 ROLE_WEIGHT 取最高权限，身份和登录态都不会再被旧档案覆盖。
    //    两次查询并行发出：login 在冷启动主链路上，客户端只有 3 秒预算。
    const [r1, r2] = await Promise.all([
      usersCol.where({ _openid: OPENID }).get(),
      usersCol.where({ openid: OPENID }).get()
    ]);
    const seen = {};
    const pushAll = (arr) => {
      (arr || []).forEach((d) => {
        if (d && d._id && !seen[d._id]) { seen[d._id] = 1; docs.push(d); }
      });
    };
    pushAll(r1.data);
    pushAll(r2.data);
  } catch (e) {
    const m = String((e && (e.errMsg || e.message)) || '');
    // 数据库尚未初始化（users 集合还不存在）：返回访客态而非抛错，
    // 避免整个登录链路失败导致首页/我的页全部报错。dbReady:false 供前端判断。
    if (/collection.*not exist|DATABASE_COLLECTION_NOT_EXIST/i.test(m)) {
      return Object.assign(visitorPayload(OPENID), { dbReady: false });
    }
    throw e;
  }

  const inWhitelist = await isAdminOpenid(OPENID);

  // 🚨 品牌列表在一次 login 里只扫一遍。
  //    历史代码在「白名单落库」和「role 兜底」两处各调了一次 getAllBrands()，
  //    每次都是 limit(1000) 扫商品表 —— 管理员登录因此很容易撞上客户端 3 秒上限，
  //    refreshProfile 抛错 → 前端保持未注册态 → 表现就是「每次重进都要重新登录」。
  let brandsCache = null;
  const brandsOnce = async () => {
    if (!brandsCache) brandsCache = await getAllBrands();
    return brandsCache;
  };

  // 主档案 = 权限最高的一条（正常只有一个档案，这条逻辑只在历史重复建档时生效）
  let best = docs[0] || null;
  docs.forEach(function (d) { if (weightOf(d && d.role) > weightOf(best && best.role)) best = d; });

  let role = (best && best.role) || 'visitor';
  docs.forEach(function (d) { if (weightOf(d && d.role) > weightOf(role)) role = d.role; });
  if (inWhitelist) role = 'admin';

  if (!docs.length) {
    await usersCol.add({
      data: {
        _openid: OPENID,
        role: role,
        pricesAuthorized: role === 'admin'
          ? { wholesale: true, dealer: true, dealerBrands: await brandsOnce() }
          : { wholesale: false, dealer: false, dealerBrands: [] },
        userInfo: null,
        hideDealerPrice: false,   // 账号级偏好：默认显示经销商价
        createdAt: db.serverDate()
      }
    });
  } else {
    // 角色需要校准（白名单命中 / 从重复档案里恢复更高权限）→ 写回主档案。
    // 必须落库：getProducts、erpApi、getOrders 等云函数按 users.role 鉴权，
    // 只在本次返回值里改成 admin 而不落库，会出现「我的页是管理员、别的接口说无权限」。
    const patch = {};
    if ((best.role || 'visitor') !== role) patch.role = role;
    if (inWhitelist) {
      // 白名单管理员：角色 + 全价目权限一并落库，保证即时生效。
      // 每次登录都重算 dealerBrands，新导入的品牌也能立即放通。
      patch.pricesAuthorized = { wholesale: true, dealer: true, dealerBrands: await brandsOnce() };
    }
    if (Object.keys(patch).length) {
      try {
        await usersCol.doc(best._id).update({ data: patch });
        Object.assign(best, patch);   // 内存同步，避免再读一次库
      } catch (e) {
        // 写失败不阻断登录：本次仍按校准后的角色返回，下次登录会再试
      }
    }
  }

  const u = best || {};
  const pa = u.pricesAuthorized || { wholesale: false, dealer: false, dealerBrands: [] };
  // 兜底前的快照：下面按角色补权限后要判断「是否真有新增」，只有变了才写库
  //（否则每次登录都多一次写，冷启动 3 秒预算经不起）
  const paBefore = JSON.stringify(pa);
  // 🚨 角色以「前面算出来的 role（含白名单）」为准，绝不能写成 `u.role || role`：
  //    白名单命中时若写库失败（catch 掉了），u.role 还是旧的 visitor，
  //    那种写法会把白名单结果覆盖掉，管理员又一次变访客。
  role = role || u.role || 'visitor';

  // 同一 openid 名下有多条档案时，登录态 / 手机号 / 资料字段取「任意一条有值的」。
  // 权限最高的那条可能是早期没有这些字段的老档案，直接用它会让登录态看起来丢了
  //（表现：每次重进小程序都要重新注册登录）。
  const pick = (key) => {
    if (u[key]) return u[key];
    for (let i = 0; i < docs.length; i++) {
      if (docs[i] && docs[i][key]) return docs[i][key];
    }
    return null;
  };

  // 🚨 角色即权限（兜底，纯加法）：管理员全权限；工程商 = 成本价；经销商 = 成本价 + 经销商价。
  // 为什么必须兜底：价目权限单独存在 users.pricesAuthorized 里，历史数据中确实存在
  // 「只改了 role、没同步 pricesAuthorized」的账号（早期授权页 / 手工改库留下的）。
  // 一旦两者不一致，工程商会被判成无权限 —— 首页挂出「仅看零售价 / 去认证」卡片、
  // 商品卡只剩零售价一档，整个页面看起来和普通访客一样。
  // 这里按角色补齐；已授权的权限绝不回收（只做 ||= 式的加法）。
  if (role === 'admin') {
    const brands = await brandsOnce();
    pa.wholesale = true;
    pa.dealer = true;
    pa.dealerBrands = brands;
  } else if (role === 'wholesaler') {
    pa.wholesale = true;
  } else if (role === 'dealer') {
    pa.wholesale = true;
    pa.dealer = true;
    if (!(pa.dealerBrands || []).length) pa.dealerBrands = await brandsOnce();
  }

  // 是否已认证（工程商 / 经销商，或拥有成本价权限）
  const certified = role === 'wholesaler' || role === 'dealer' || !!pa.wholesale;

  // ── 把「角色兜底」的结果**写回库**（2026-11-03，审计 P0-13）──
  // 🚨 这是三套取价口径的根因：兜底只写进了本次响应，没落库。
  //    · login / getProducts 有兜底 → 客户在页面上看到成本价、经销价；
  //    · createOrder 只读库里的 pricesAuthorized → 没有任何兜底 → 按零售价扣款。
  //    结果就是「看到经销价、被按零售价收钱」，是最容易招投诉的一类错账。
  //    现在兜底结果直接落到 users，各函数读到的就是同一份授权，不再有第二套算法。
  // 只在真有新增时写：这让历史账号**自愈一次**，之后每次登录都不再产生写操作。
  // 写失败不阻断登录（本次仍按兜底结果返回，下次登录会再试）。
  if (docs && docs.length && JSON.stringify(pa) !== paBefore) {
    try {
      await Promise.all(docs.map(function (d) {
        return usersCol.doc(d._id).update({ data: { pricesAuthorized: pa } }).catch(function () { return null; });
      }));
    } catch (e) { /* 不阻断 */ }
  }

  // 系统是否已有管理员：用于前端决定「开通按钮」默认放开还是隐藏。
  // 用 limit(1) 代替 count()：只需要判「有没有」，count 是全表统计，商品/用户量大时很慢，
  // 而 login 挂在冷启动主链路上（客户端 3 秒上限），慢一步整个登录态就刷不出来。
  let hasAdmin = false;
  try {
    const adminOne = await db.collection('users').where({ role: 'admin' }).limit(1).get();
    hasAdmin = (adminOne.data || []).length > 0;
  } catch (e) {
    hasAdmin = false;
  }

  // 公司管理员（v1.5.99）：本人是某公司的创建者，或被创建者列入该公司 admins 名单。
  // 用于前端放通管理后台入口（与平台管理员 users.role==='admin' 正交，不动定价档位）。
  let companyAdmin = false;
  try {
    const ca = await db.collection('customers').where(_.or([
      { ownerOpenid: OPENID }, { admins: OPENID }
    ])).limit(1).get();
    companyAdmin = (ca.data || []).length > 0;
  } catch (e) { companyAdmin = false; }

  return {
    openid: OPENID,
    role: role,
    pricesAuthorized: {
      wholesale: !!pa.wholesale,
      dealer: !!pa.dealer,
      dealerBrands: pa.dealerBrands || [],
      showStock: !!pa.showStock
    },
    // 能否查看库存（管理员恒 true，授权客户在授权页由管理员开关）
    showStock: role === 'admin' || !!pa.showStock,
    userInfo: pick('userInfo') || null,
    company: pick('company') || '',
    realName: pick('realName') || '',
    phone: pick('phone') || '',   // 微信授权的真实手机号（手机号快速验证写入），后台据此联系客户
    hideDealerPrice: docs.some((d) => !!(d && d.hideDealerPrice)),   // 账号级偏好：浏览时是否隐藏经销商价（跨设备生效）
    certified,
    wxSynced: !!pick('wxSynced'),
    registered: !!pick('registered'),
    hasAdmin: hasAdmin,
    companyAdmin: companyAdmin,
    dbReady: true
  };
};
