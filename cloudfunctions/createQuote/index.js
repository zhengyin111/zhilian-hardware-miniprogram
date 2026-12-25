// cloudfunctions/createQuote/index.js
// 生成报价单快照（quoteSheets）：服务端强制口径——成本列=成本价，单价=零售价，
// 经销商价不写入任何对外单据。
//
// 🚨 2026-11-03 安全修复（审计第 3 批「报价单服务端重算」）：
//   原来三件事全是前端说了算：
//     ① `costPrice: i.costPrice // 正式环境应在此按 products 集合重算` —— 注释自己都写了没做；
//     ② unitPrice 同样直接用前端值，改个数字就能生成一张任意金额的报价单；
//     ③ 落库不写 _openid，单据无主，谁也说不清是谁生成的。
//   现在：必须登录 → 落 _openid；items 上限 200；单价/成本价一律回源 products 重算，
//   成本价只在保存人**确实有成本价授权**时才落库（没授权就 null，不留痕）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const MAX_ITEMS = 200;

function clean(s, n) { return String(s == null ? '' : s).trim().slice(0, n || 120); }

// 缺字段/空串/非数/0/负数 一律 null —— 绝不拿「没填」当 0（0 元单据就是这么来的）
function posNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return (isFinite(n) && n > 0) ? n : null;
}

// 成本价可见性：管理员 / 工程商 / 经销商 / 任一档价目授权（与前端 isCostAuthorized 同口径）
const ROLE_RANK = { admin: 4, dealer: 3, wholesaler: 2, registered: 1, visitor: 0 };

async function loadProfile(openid) {
  const prof = { role: 'visitor', isAdmin: false, cost: false };
  if (!openid) return prof;

  let inWhitelist = false;

  let docs = [];
  try {
    // users 双主键（_openid / 业务字段 openid）必须并集查，只查一个会漏人
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).get(),
      db.collection('users').where({ openid: openid }).get()
    ]);
    const seen = {};
    (a.data || []).concat(b.data || []).forEach(function (u) {
      if (u && u._id && !seen[u._id]) { seen[u._id] = 1; docs.push(u); }
    });
  } catch (e) { docs = []; }

  let role = 'visitor';
  let paWholesale = false;
  let paDealer = false;
  docs.forEach(function (u) {
    const r = (u && u.role) || 'visitor';
    if ((ROLE_RANK[r] || 0) > (ROLE_RANK[role] || 0)) role = r;
    const pa = (u && u.pricesAuthorized) || {};
    if (pa.wholesale) paWholesale = true;
    if (pa.dealer) paDealer = true;
  });
  if (inWhitelist) role = 'admin';

  // v1.6.11：profile.isAdmin 只给超管；普通 admin 档按 pricesAuthorized 档位计价
  let isSuper = docs.some(function (u) { return u && u.isSuper === true; });
  if (!isSuper && role === 'admin') {
    try {
      const sr = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const sd = sr && sr.data; const sdoc = Array.isArray(sd) ? sd[0] : sd;
      if (sdoc && Array.isArray(sdoc.openids) && sdoc.openids.indexOf(openid) >= 0) isSuper = true;
    } catch (e) { /* 无配置 */ }
  }
  // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底：role==='admin' 视为超管
  if (!isSuper && role === 'admin') {
    try {
      const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
      let hasAny = !!(pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0);
      if (!hasAny) {
        const su = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
        hasAny = !!(su && (su.data || []).length > 0);
      }
      // v1.6.19：只有整个系统唯一 admin 才兜底成超管
      if (!hasAny) {
        const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
        const ids = (allA.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
        if (ids.length === 1 && ids[0] === openid) isSuper = true;
        else if (ids.length > 1 && ids.indexOf(openid) >= 0) {
          // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）
        }
      }
    } catch (e) { /* 忽略 */ }
  }
  prof.role = role;
  prof.isAdmin = isSuper;
  prof.cost = prof.isAdmin || role === 'wholesaler' || role === 'dealer' || paWholesale || paDealer || (role === 'admin');
  return prof;
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };

  const ev = event || {};
  const raw = Array.isArray(ev.items) ? ev.items.slice(0, MAX_ITEMS) : [];
  if (!raw.length) return { success: false, errMsg: '空报价单' };

  // 数量校验：只接受 1~99999 的整数（小数/负数/0 都会让合计失真）
  const keep = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i] || {};
    const q = Number(it.quantity);
    const label = clean(it.model || it.productId || ('第 ' + (i + 1) + ' 行'), 40);
    if (!isFinite(q) || q <= 0 || Math.floor(q) !== q) {
      return { success: false, errMsg: '商品「' + label + '」的数量必须是大于 0 的整数' };
    }
    if (q > 99999) return { success: false, errMsg: '商品「' + label + '」数量超出上限（99999）' };
    const pid = String(it.productId == null ? '' : it.productId).trim();
    if (!pid) return { success: false, errMsg: '「' + label + '」缺少商品编号（productId）' };
    keep.push({ raw: it, quantity: q, productId: pid });
  }

  const prof = await loadProfile(OPENID);

  // 回源取商品：批量 _.in（一件一次查询，200 行就是 200 次往返，必然超时）
  const ids = Array.from(new Set(keep.map(function (k) { return k.productId; })));
  const map = {};
  try {
    const col = db.collection('products');
    const [byId, byOid] = await Promise.all([
      col.where({ id: _.in(ids) }).limit(MAX_ITEMS).get(),
      col.where({ _id: _.in(ids) }).limit(MAX_ITEMS).get()
    ]);
    (byId.data || []).concat(byOid.data || []).forEach(function (p) {
      if (!p) return;
      if (p.id) map[String(p.id)] = p;
      if (p._id) map[String(p._id)] = p;
    });
  } catch (e) {
    // 商品库读不到 → 绝不能退回「按前端价格落库」，那就是本次要修的漏洞。
    return { success: false, errMsg: '读取商品价格失败，请稍后重试' };
  }

  const quoteItems = [];
  const noPrice = [];      // 商品在，但零售价缺失 / 为 0
  const missing = [];      // 商品库查不到（多半是已删除）
  for (const k of keep) {
    const p = map[k.productId];

    if (!p) {
      // 商品库查不到：按原快照保留（不编价），标 priceMissing 并提示 —— 不拦保存
      missing.push(clean(k.raw.model || k.productId, 30));
      const u = posNum(k.raw.unitPrice);
      quoteItems.push({
        productId: k.productId,
        name: clean(k.raw.name, 120),
        model: clean(k.raw.model, 80),
        unit: clean(k.raw.unit, 20),
        quantity: k.quantity,
        costPrice: prof.cost ? posNum(k.raw.costPrice) : null,
        unitPrice: u == null ? 0 : u,
        priceMissing: true
      });
      continue;
    }

    const retail = posNum(p.retailPrice);
    // 零售价缺失/为 0：允许落库（0 元行），但标记并提示补价
    if (retail == null) noPrice.push(clean(p.model || k.productId, 30));
    const row = {
      productId: k.productId,
      name: clean(k.raw.name || p.name, 120),
      model: p.model || k.raw.model || '',
      unit: p.unit || k.raw.unit || '',
      quantity: k.quantity,
      // 成本价：没授权就 null（不把内部价写进可能被转发的单据）
      costPrice: prof.cost ? posNum(p.wholesalePrice) : null,
      // 单价对外恒为零售价，取商品库权威值；缺价记 0，不编数
      unitPrice: retail == null ? 0 : retail
    };
    if (retail == null) row.priceMissing = true;
    quoteItems.push(row);
  }

  let warn = '';
  if (missing.length || noPrice.length) {
    const head = function (arr) {
      return arr.slice(0, 3).join('、') + (arr.length > 3 ? ' 等 ' + arr.length + ' 个型号' : '');
    };
    const seg = [];
    if (noPrice.length) seg.push(head(noPrice) + ' 没有零售价（已按 ¥0 记入）');
    if (missing.length) seg.push(head(missing) + ' 在商品库中已查不到（保留原价快照）');
    warn = seg.join('；');
  }

  const cents = quoteItems.reduce(function (s, i) {
    const q = Number(i.quantity) || 0;
    const u = Number(i.unitPrice) || 0;
    return s + Math.round(u * q * 100);
  }, 0);

  // options 是展示项（抬头/备注等），不参与金额；只做大小限制，防止塞进一个巨型对象
  let options = {};
  try {
    const o = ev.options;
    if (o && typeof o === 'object' && JSON.stringify(o).length <= 4000) options = o;
  } catch (e) { options = {}; }

  const res = await db.collection('quoteSheets').add({
    data: {
      _openid: OPENID,          // 单据必须有主，否则无从追溯是谁生成的
      items: quoteItems,
      total: cents / 100,       // 合计由服务端算，前端传什么不作数
      options: options,
      priceWarn: warn || '',
      createdAt: db.serverDate()
    }
  });
  return { success: true, quoteId: res._id, total: cents / 100, count: quoteItems.length, warn: warn || '' };
};
