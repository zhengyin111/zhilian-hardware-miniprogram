// cloudfunctions/login/index.js
// 静默登录：写入 users 集合，返回角色与价格授权状态（服务端为唯一可信源）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 🚨 角色优先级（2026-11-03 故障根因之一）
// 同一个 openid 名下**可能有多条档案**：历史写入路径只存了业务字段 openid（没有 _openid），
// 或者某个云函数在「按 _openid 查不到」时顺手 add 了一条新档案。
// 一旦出现重复档案，登录若取到那条 visitor，管理员就「变成访客」了。
// 因此：身份一律取「权限最高的那条」，且**只升不降**。
const ROLE_WEIGHT = { admin: 5, dealer: 4, wholesaler: 3, visitor: 1 };
function weightOf(role) { return ROLE_WEIGHT[role] || 0; }

// v1.6.60：平台管理员的口径改为「个人身份」—— roles 里的 admin 由超管在成员管理逐个授予/取消，
// 登录态里不再有「超管公司员工自动共享 / 公司 platformAdmin 全员共享」的旁路。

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
    companyIsPlatformAdmin: false,
    certified: false,
    wxSynced: false,
    registered: false,
    hasAdmin: false,
    isSuper: false,
    superExists: false,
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

  // v1.6.11：超管（平台所有者）= users.isSuper===true 或 config.platformSuper.openids 含本人。
  // 只有超管能行使「超管专属」能力（平台模型 / 全局知识库 / 设超管）并保留 admin 的全品牌直通。
  let isSuper = docs.some(function (d) { return d && d.isSuper === true; });
  if (!isSuper && role === 'admin') {
    try {
      const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
      if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(OPENID) >= 0) isSuper = true;
    } catch (e) { /* 无配置 */ }
  }
  // v1.5.105：adminWhitelist 白名单机制退役 —— 角色只由 users 档案决定，掉档恢复去控制台改 users.role。

  if (!docs.length) {
    await usersCol.add({
      data: {
        _openid: OPENID,
        role: role,
        // v1.6.11：admin 档不再默认写全品牌 —— 超管走下方兜底全品牌；普通 admin 至少给成本价（工程商档），
        // 具体价目档由超管/公司管理员在 company/adminSetPerm 里设。
        pricesAuthorized: role === 'admin'
          ? (isSuper ? { wholesale: true, dealer: true, dealerBrands: await brandsOnce() } : { wholesale: true, dealer: false, dealerBrands: [] })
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
  // v1.6.11：只有超管（isSuper）享受 role='admin' 的全品牌直通；普通平台管理员档（admin）
  // 的价目档与普通员工同口径走 pricesAuthorized（adminSetPerm / 公司页设的那一档），不再白拿全品牌。
  // 保底：admin 档若一条 pricesAuthorized 都没配过（historic 数据），至少给成本价（工程商档），
  // 避免「登录后三档价全无」；有配过的按配的档来。
  if (role === 'admin') {
    if (isSuper) {
      const brands = await brandsOnce();
      pa.wholesale = true;
      pa.dealer = true;
      pa.dealerBrands = brands;
    } else if (!pa.wholesale && !pa.dealer) {
      pa.wholesale = true;
    }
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

  // v1.6.11 补：系统里是否已存在任何超管（名单或 users.isSuper）→ 前端据此决定「老口径兜底」是否生效。
  // 一个超管都没有（新上线 / 名单配漏）时，前端把 role==='admin' 退回当超管用，避免管理员被锁在门外；
  // 一旦有人认领 / 名单配好，superExists=true，兜底自动失效（普通 admin 档回到受公司管理）。
  let superExists = false;
  if (isSuper) {
    superExists = true;
  } else {
    try {
      const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
      if (pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0) superExists = true;
    } catch (e) { /* 无配置 */ }
    if (!superExists) {
      try {
        const su = await db.collection('users').where({ isSuper: true }).limit(1).get();
        superExists = (su.data || []).length > 0;
      } catch (e) { /* 忽略 */ }
    }
  }

  // 公司管理员（v1.5.99）：本人是某公司的创建者，或被创建者列入该公司 admins 名单。
  // 用于前端放通管理后台入口（与平台管理员 users.role==='admin' 正交，不动定价档位）。
  // v1.5.165：同一条查询顺带算出「公司普通成员」(members 含本人但不是创建者) ——
  // 这类账号即使在客户管理里被标成平台管理员档，在 ERP 对接页也按员工形态处理
  // （只填自己的 ERP 账号，不露出「启用直连 / 下单自动开单」）。
  // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底：role==='admin' 本次登录按超管下发
  //（前端 superExists=false 已同样兜底；这里让 login 的 isSuper 也一致，避免两端口径打架）
  // v1.6.19：只有整个系统**只有一个 admin**才把他当超管；有多个 admin（你+员工）时不再兜底，
  // 否则员工会全部显示成超管（v1.6.12 的兜底过宽）。
  if (!superExists && role === 'admin') {
    try {
      const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true, openid: true }).limit(50).get().catch(function () { return { data: [] }; });
      const ids = (allA.data || []).map(function (u) { return u && (u._openid || u.openid); }).filter(Boolean);
      if (ids.length === 1 && ids[0] === OPENID) isSuper = true;
      // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）。
      // 系统未登记超管且多 admin 时，只把「第一个 admin」留作老口径兜底已经够用 ——
      // 不再从 customers.platformAdmin 反推超管，否则普通公司管理员会被误判成超管。
    } catch (e) { /* 忽略 */ }
  }

  let companyAdmin = false;
  let companyStaff = false;
  // v1.6.60：平台管理员改为**个人身份**（users.role==='admin'，仅超管在成员管理逐个授予 / 取消），
  // 不再按「公司 platformAdmin=true / 超管公司的员工天然共享」放通 ——
  // 取消某位员工的平台管理员后必须立刻失去管理入口与全站角标，不再被公司级开关兜着继续放通。
  // 前端 companyIsPlatformAdmin 字段名沿用，语义收敛为「本人当前是平台管理员」。
  const companyIsPlatformAdmin = (role === 'admin');
  try {
    const ca = await db.collection('customers').where(_.or([
      { ownerOpenid: OPENID }, { admins: OPENID }, { members: OPENID }
    ])).field({ ownerOpenid: true, admins: true, members: true }).limit(100).get();
    const docs = ca.data || [];
    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      if (!doc) continue;
      const isAdmin = (doc.admins || []).indexOf(OPENID) >= 0;
      if (doc.ownerOpenid === OPENID || isAdmin) companyAdmin = true;
      if (doc.ownerOpenid !== OPENID && (isAdmin || (doc.members || []).indexOf(OPENID) >= 0)) companyStaff = true;
    }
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
    showStock: isSuper || !!pa.showStock,   // v1.6.11：库存查看只给超管恒开；普通 admin 档看公司是否授权
    userInfo: pick('userInfo') || null,
    company: pick('company') || '',
    realName: pick('realName') || '',
    phone: pick('phone') || '',   // 微信授权的真实手机号（手机号快速验证写入），后台据此联系客户
    hideDealerPrice: docs.some((d) => !!(d && d.hideDealerPrice)),   // 账号级偏好：浏览时是否隐藏经销商价（跨设备生效）
    certified,
    wxSynced: !!pick('wxSynced'),
    registered: !!pick('registered'),
    hasAdmin: hasAdmin,
    superExists: superExists,
    companyAdmin: companyAdmin,
    companyIsPlatformAdmin: companyIsPlatformAdmin,
    companyStaff: companyStaff,   // v1.5.165 公司普通成员（非创建者）：ERP 页按员工形态展示
    isSuper: isSuper,             // v1.6.11 超管（平台所有者）：只有超管保留 admin 全品牌直通与超管专属能力
    dbReady: true
  };
};
