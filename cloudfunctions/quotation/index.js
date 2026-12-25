// cloudfunctions/quotation/index.js
// 报价单：购物车内容可「存为报价单」（带项目名称备注），之后可直接提交为订单。
// 与 pages/quote/generate（图片版报价单文档）互不影响，本集合为 quotations。
// 结构：{ _openid, note, items:[{productId,model,unit,quantity,unitPrice}],
//         total, status:'draft'|'ordered', orderId, orderNo, createdAt, orderedAt }
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const MAX_QUOTES = 50;
// items 上限：一张报价单 200 行足够覆盖任何工程清单；不设上限等于允许一次写进任意大的数组
// （单文档 16MB 上限之前就会先把预览页和导出拖死），同时也把下面回源查商品的 _.in 控制在安全范围。
const MAX_ITEMS = 200;

function clean(s, n) { return String(s == null ? '' : s).trim().slice(0, n || 120); }

// 金额清洗：缺字段 / 空串 / 非数 / 0 / 负数 一律当「没有这一档价」，返回 null。
// 🚨 绝不能用 `Number(x) || 0`：那会把「没填」和「填了 0」压成同一个值，
//    0 元报价单、0 元订单都是从这里漏出去的（审计第 6/7 条同源）。
function posNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return (isFinite(n) && n > 0) ? n : null;
}

/* ---------------- 身份与价目授权（与 login / getProducts / createOrder 同一口径） ---------------- */
// 🚨 三条铁律，改之前先看这里：
//   ① 管理员判定 = users.role==='admin'（v1.5.105 白名单机制已退役）；
//      `doc().get()` 返回的是对象（不是数组），写 res.data[0] 恒 undefined = 白名单永远不生效。
//   ② users 在本项目有**两套主键**：云函数写的档案带 _openid，早期脚本写的只有业务字段 openid。
//      只查一个必然漏人 —— 漏了就是「明明授权了却看不到成本价」。
//   ③ 同一人可能有多条档案（一条 admin、一条 visitor），角色取**最高**，授权取**并集**。
//      取 data[0] 全看运气：撞上 visitor 那条，成本价整列消失。
const ROLE_RANK = { admin: 4, dealer: 3, wholesaler: 2, registered: 1, visitor: 0 };

async function loadProfile(openid) {
  const prof = { role: 'visitor', isAdmin: false, cost: false, dealer: false, dealerBrands: [] };
  if (!openid) return prof;

  let inWhitelist = false;

  let docs = [];
  try {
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
  const brands = [];
  let paWholesale = false;
  let paDealer = false;
  docs.forEach(function (u) {
    const r = (u && u.role) || 'visitor';
    if ((ROLE_RANK[r] || 0) > (ROLE_RANK[role] || 0)) role = r;
    const pa = (u && u.pricesAuthorized) || {};
    if (pa.wholesale) paWholesale = true;
    if (pa.dealer) paDealer = true;
    if (Array.isArray(pa.dealerBrands)) brands.push.apply(brands, pa.dealerBrands);
  });
  if (inWhitelist) role = 'admin';

  // v1.6.11：profile.isAdmin 只给超管（全品牌直通）；普通 admin 档按 pricesAuthorized 档位计价，
  // 不再凭 role='admin' 白拿全品牌经销价（role 保留 admin 仅作管理后台身份）。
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
  // v1.5.99：公司管理员可保存赠品行，但定价档位（cost/dealer）仍按其用户档位，不放通管理员价
  prof.isCompanyAdmin = prof.isAdmin || (await isCompanyAdminOpenid(openid));
  // 成本价可见 = 超管 / 工程商 / 经销商 / 任一档价目授权（与前端 isCostAuthorized 一致）
  // v1.6.11：普通 admin 档按授权档来；从未配过授权的历史 admin 至少给成本价
  prof.cost = prof.isAdmin || role === 'wholesaler' || role === 'dealer' || paWholesale || paDealer || (role === 'admin');
  prof.dealer = prof.isAdmin || role === 'dealer' || paDealer;
  prof.dealerBrands = Array.from(new Set(brands.filter(function (b) { return typeof b === 'string' && b; })));
  return prof;
}

/* ---------------- 报价单价格重算（服务端权威） ---------------- */
// 🚨 2026-11-03 安全修复（审计第 3 批「报价单服务端重算」）：
//   原来 `total` 直接由前端传来的 unitPrice 累加、update 只锁数量不校验单价 ——
//   改一个数字就能得到一张任意金额的报价单，且这张单会被转发给客户的落地页读取。
//
//   重算口径（**不套用下单的最低可见价**，两者语义不同，别混）：
//     报价单是「对外价目表」，单价列 = 零售价，始终取 products 里的权威零售价，与谁保存无关；
//     成本价 / 经销商价是内部列，按**保存人**的授权决定落不落库（不授权就存 null，不留痕）；
//     合计 total = Σ 零售价 × 数量（按分累加，避免浮点漂移）。
//
//   顺带修掉一个既有不一致：generate 页按零售价算 total，购物车编辑态却按「自己拿货价」
//   算（decorateCartItem 的 orderPrice）—— 同一张报价单从两个入口保存，金额不一样。
//   现在两个入口都由这里算，结果只取决于商品库。
//
//   ⚠️ 缺价 / 商品已删**不阻断保存**，只标 priceMissing 并在返回值里带一句 warn（见下方）。
//      拦截点在下单（createOrder 对 0 价与查不到的商品是硬拦的），报价单是可以再改的稿子。
async function loadProducts(ids) {
  const map = {};
  if (!ids.length) return map;
  const col = db.collection('products');
  // 兼容两种数据形态：产品带显式 id（seed / 导入写入），或只有文档 _id（老数据）。
  // 一次 _.in 批量取，避免一件商品一次查询（200 行就是 200 次往返，3 秒必爆）。
  const [byId, byOid] = await Promise.all([
    col.where({ id: _.in(ids) }).limit(MAX_ITEMS).get().catch(function () { return { data: [] }; }),
    col.where({ _id: _.in(ids) }).limit(MAX_ITEMS).get().catch(function () { return { data: [] }; })
  ]);
  (byId.data || []).concat(byOid.data || []).forEach(function (p) {
    if (!p) return;
    if (p.id) map[String(p.id)] = p;
    if (p._id) map[String(p._id)] = p;
  });
  return map;
}

async function repriceItems(rawItems, prof) {
  const raw = Array.isArray(rawItems) ? rawItems.slice(0, MAX_ITEMS) : [];
  if (!raw.length) throw new Error('购物车为空，没有可保存的商品');

  // ── 赠品行（买赠活动，2026-11-04）：仅管理员可保存 ──
  // 与 createOrder 同一条资损红线：0 元行只开给管理员。普通客户带 gift 保存报价单 → 拒绝。
  if (raw.some(function (i) { return !!(i && i.gift); }) && !prof.isCompanyAdmin) {
    throw new Error('赠品行仅管理员可保存。如需买赠，请联系客服由管理员代开。');
  }

  // 第一步：数量校验 + 过滤。数量 0/空 = 移除该行（与 update 的既有语义一致），不报错。
  const keep = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i] || {};
    const q = Number(it.quantity);
    if (!isFinite(q) || q <= 0) continue;
    const label = clean(it.model || it.productId || ('第 ' + (i + 1) + ' 行'), 40);
    if (Math.floor(q) !== q) throw new Error('商品「' + label + '」的数量必须是整数');
    if (q > 99999) throw new Error('商品「' + label + '」数量超出上限（99999）');
    const pid = String(it.productId == null ? '' : it.productId).trim();
    if (!pid) throw new Error('「' + label + '」缺少商品编号（productId），请从购物车重新加入后再保存');
    keep.push({ raw: it, quantity: q, productId: pid });
  }
  if (!keep.length) throw new Error('购物车为空，没有可保存的商品');

  const ids = Array.from(new Set(keep.map(function (k) { return k.productId; })));
  const map = await loadProducts(ids);
  const missing = [];    // 商品库查不到（多半是商品已删除）
  const noPrice = [];    // 商品在，但零售价缺失 / 为 0

  // 🚨 定调（2026-11-03）：**不拦**。两种情况都照常存下来，只标记 + 回报提示。
  //    理由：拦在这里用户没有出路 —— 删掉的商品在购物车里可能还有一行，改价要去商品管理，
  //    而「保存不了」比「保存下来带个空价行」更像故障。真正不能妥协的是**下单**（createOrder
  //    仍然硬拦 0 价与查不到的商品），报价单只是一张可以再改的稿子。
  //    标记 priceMissing 的行：单价保持 0/空（不伪造），仍计入合计（0 不影响总额），
  //    前端据 warn 弹一次提示，让用户知道哪几行要补价再发出去。
  const items = keep.map(function (k) {
    const isGift = !!(k.raw && k.raw.gift);
    const p = map[k.productId];

    if (!p) {
      // 商品已从商品库移除：按原快照原样保留（型号/单位/数量/图片，价格也保留），
      // 标 priceMissing。这类行本来就无法下单（createOrder 会拦「商品不存在」），
      // 所以保留前端传来的旧价不构成价格伪造通道，反而让这张单还能被看懂和修改。
      missing.push(clean(k.raw.model || k.productId, 30));
      if (isGift) {
        // 赠品行：价格恒 0（不找回原价），保留 gift 标记供下单链路识别
        return {
          productId: k.productId,
          model: clean(k.raw.model, 80),
          brand: clean(k.raw.brand, 40),
          categoryId: k.raw.categoryId || '',
          categoryName: clean(k.raw.categoryName, 40),
          summary: clean(k.raw.summary, 200),
          unit: clean(k.raw.unit, 20),
          quantity: k.quantity,
          unitPrice: 0,
          retailPrice: null,
          wholesalePrice: prof.cost ? posNum(k.raw.wholesalePrice) : null,
          dealerPrice: prof.dealer ? posNum(k.raw.dealerPrice) : null,
          params: (Array.isArray(k.raw.params) ? k.raw.params : []).slice(0, 8),
          image: k.raw.image || '',
          priceMissing: true,
          gift: true
        };
      }
      const r = posNum(k.raw.retailPrice);
      const u = posNum(k.raw.unitPrice);
      const price = r != null ? r : (u != null ? u : 0);
      return {
        productId: k.productId,
        model: clean(k.raw.model, 80),
        brand: clean(k.raw.brand, 40),
        categoryId: k.raw.categoryId || '',
        categoryName: clean(k.raw.categoryName, 40),
        summary: clean(k.raw.summary, 200),
        unit: clean(k.raw.unit, 20),
        quantity: k.quantity,
        unitPrice: price,
        retailPrice: r != null ? r : null,
        wholesalePrice: prof.cost ? posNum(k.raw.wholesalePrice) : null,
        dealerPrice: prof.dealer ? posNum(k.raw.dealerPrice) : null,
        params: (Array.isArray(k.raw.params) ? k.raw.params : []).slice(0, 8),
        image: k.raw.image || '',
        priceMissing: true
      };
    }

    const retail = posNum(p.retailPrice);
    // 零售价缺失/为 0：允许保存（0 元行），但标记出来提示补价 ——
    // 报价单会导出 Excel 发给客户，0 元行本身不拦，烂在「无人知晓」才拦。
    // 🚨 赠品行的 0 是刻意的（买赠活动），绝不能进「缺价」提示。
    if (retail == null && !isGift) noPrice.push(clean(p.model || k.productId, 30));

    const brand = p.brand || k.raw.brand || '';
    // 经销商价：与前端 canSeeDealerPrice 同口径 —— 管理员全品牌直通，其余须品牌在放通列表内。
    const showDealer = prof.dealer && (prof.isAdmin || (!!brand && prof.dealerBrands.indexOf(brand) >= 0));
    const params = Array.isArray(k.raw.params) ? k.raw.params
      : (Array.isArray(p.params) ? p.params : []);

    const row = {
      productId: k.productId,
      model: p.model || k.raw.model || '',
      brand: brand,
      categoryId: p.categoryId || k.raw.categoryId || '',
      // 类别名只在商品库侧没有字段，沿用前端快照（纯展示，不参与金额）
      categoryName: k.raw.categoryName || '',
      summary: (p.summary != null && p.summary !== '') ? p.summary : (k.raw.summary || ''),
      unit: p.unit || k.raw.unit || '',
      quantity: k.quantity,
      // 对外单价 = 零售价（服务端权威，前端传什么都不作数）；缺价记 0，不编一个数出来
      // 🚨 赠品行例外：单价恒 0（买赠活动），不按零售价重算，否则赠品会变成正价行
      unitPrice: isGift ? 0 : (retail == null ? 0 : retail),
      retailPrice: retail,           // 缺价保持 null，别用 0 冒充「已定价」
      // 内部两档：没授权就存 null，绝不把内部价写进会被转发出去的单据
      wholesalePrice: prof.cost ? posNum(p.wholesalePrice) : null,
      dealerPrice: showDealer ? posNum(p.dealerPrice) : null,
      params: params.slice(0, 8),
      image: k.raw.image || p.image || (Array.isArray(p.images) ? (p.images[0] || '') : '')
    };
    if (isGift) row.gift = true;
    if (retail == null && !isGift) row.priceMissing = true;
    return row;
  });

  // 提示语：给用户看的一句话，不阻断保存
  let warn = '';
  if (missing.length || noPrice.length) {
    const head = function (arr) {
      return arr.slice(0, 3).join('、') + (arr.length > 3 ? ' 等 ' + arr.length + ' 个型号' : '');
    };
    const seg = [];
    if (noPrice.length) seg.push(head(noPrice) + ' 没有零售价（已按 ¥0 记入，请补价后再发给客户）');
    if (missing.length) seg.push(head(missing) + ' 在商品库中已查不到（保留原价快照，无法下单）');
    warn = seg.join('；');
  }

  // 按「分」累加：9.9×3 直接加会得到 29.700000000000003，落库后导出 Excel 会带一长串小数
  const cents = items.reduce(function (s, i) {
    const q = Number(i.quantity) || 0;
    const u = Number(i.unitPrice) || 0;
    return s + Math.round(u * q * 100);
  }, 0);
  return { items: items, total: cents / 100, warn: warn };
}

async function ensureCollection(name) {
  try { await db.createCollection(name); } catch (e) { /* 已存在 */ }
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
exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  const ev = event || {};
  const col = db.collection('quotations');
  await ensureCollection('quotations');

  // 身份/授权只查一次（白名单 + 两份 users 查询），各 action 复用
  let _prof = null;
  const prof = async function () { if (!_prof) _prof = await loadProfile(OPENID); return _prof; };

  try {
    switch (ev.action) {
      case 'save': {
        const note = clean(ev.note, 80);
        if (!note) return { success: false, errMsg: '请填写项目名称（备注）' };
        const items = Array.isArray(ev.items) ? ev.items : [];
        if (!items.length) return { success: false, errMsg: '购物车为空，没有可保存的商品' };
        const cnt = await col.where({ _openid: OPENID, status: 'draft' }).count();
        if ((cnt.total || 0) >= MAX_QUOTES) return { success: false, errMsg: '未提交的报价单最多 ' + MAX_QUOTES + ' 条，请先清理' };
        // 价格一律由服务端按商品库重算（见 repriceItems 注释）
        const priced = await repriceItems(items, await prof());
        const res = await col.add({ data: {
          _openid: OPENID,
          note: note,
          items: priced.items,
          total: priced.total,
          status: 'draft',
          orderId: '', orderNo: '',
          // 缺价行的型号清单（补价后重新保存一次即消）——存下来，列表/详情也能提示
          priceWarn: priced.warn || '',
          createdAt: db.serverDate(), updatedAt: db.serverDate()
        }});
        // warn 只用于提示，不影响 success：前端据此弹一次「哪几行没价」
        return { success: true, id: res._id, total: priced.total, count: priced.items.length, warn: priced.warn || '' };
      }
      case 'list': {
        const me = await prof();
        const where = (me.isAdmin && ev.all) ? {} : { _openid: OPENID };
        const LIMIT = 100;
        let list = [];
        // orderBy 必须带次级 _id：同一秒建的单 createdAt 完全相同，没有次级键时
        // skip 翻页会重复/漏条（与订单列表同一类坑）。
        for (let skip = 0; skip <= 10000; skip += LIMIT) {
          const r = await col.where(where)
            .orderBy('createdAt', 'desc').orderBy('_id', 'desc')
            .skip(skip).limit(LIMIT).get();
          list = list.concat(r.data || []);
          if ((r.data || []).length < LIMIT) break;
        }
        // 管理员看全部时带出归属人资料
        if (me.isAdmin && ev.all) {
          const opens = list.map(q => q._openid).filter((v, i, a) => v && a.indexOf(v) === i);
          let umap = {};
          if (opens.length) {
            try {
              const us = await db.collection('users').where({ _openid: _.in(opens) }).get();
              (us.data || []).forEach(u => { umap[u._openid] = (u.company || '') + (u.realName ? ' · ' + u.realName : ''); });
            } catch (e) {}
          }
          list.forEach(q => { q.ownerText = umap[q._openid] || '未注册用户'; });
        }
        return { success: true, list: list, all: !!(me.isAdmin && ev.all) };
      }
      // 单条详情：本人或管理员可读；editable 告诉前端能否编辑（本人 + 未提交订单）。
      // 对外分享：非本人请求时若带 share:true，降级返回「对外摘要」——仅零售价口径，
      // 绝不带成本价/经销商价/_openid（报价单经微信转发给客户后，客户打开预览就走这条路）。
      // ⚠️ doc().get() 对不存在的文档会抛异常，这里统一走 where 查询（查不到返回空数组），避免异常裸奔。
      case 'get': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在' };
        const owner = q._openid === OPENID;
        if (!owner && !(await prof()).isAdmin) {
          if (!ev.share) return { success: false, errMsg: '无权查看该报价单' };
          return { success: true, share: true, quote: {
            _id: q._id, note: q.note, status: q.status, createdAt: q.createdAt,
            items: (q.items || []).map(function (i) {
              return {
                productId: i.productId, model: i.model, brand: i.brand || '',
                categoryName: i.categoryName || '', summary: i.summary || '', unit: i.unit || '',
                quantity: i.quantity,
                unitPrice: i.retailPrice != null ? i.retailPrice : (Number(i.unitPrice) || 0)
              };
            })
          }};
        }
        return { success: true, quote: q, editable: owner && q.status !== 'ordered' };
      }
      // 编辑保存：仅本人、且未提交订单的草稿可改。数量为 0 的行视为移除。
      // 单价不在详情页开放编辑——保存时服务端按商品库重算，改快照价只会误导。
      case 'update': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id, _openid: OPENID }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在或无权修改' };
        if (q.status === 'ordered') return { success: false, errMsg: '已提交订单的报价单不能再编辑' };
        const note = clean(ev.note, 80);
        if (!note) return { success: false, errMsg: '请填写项目名称（备注）' };
        const priced = await repriceItems(ev.items, await prof());
        await col.doc(ev.id).update({ data: {
          note: note, items: priced.items, total: priced.total,
          priceWarn: priced.warn || '', updatedAt: db.serverDate()
        }});
        return { success: true, total: priced.total, count: priced.items.length, warn: priced.warn || '' };
      }
      // 购物车（报价单编辑态）里直接「提交订单」后，由 confirm 页回调这里把该报价单
      // 标记为已转订单——否则它会永远停在「待提交」，且内容与实际订单脱节。幂等。
      case 'markOrdered': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id, _openid: OPENID }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在或无权操作' };
        if (q.status === 'ordered') return { success: true };
        await col.doc(ev.id).update({ data: {
          status: 'ordered', orderId: ev.orderId || '', orderNo: ev.orderNo || '',
          orderedAt: db.serverDate(), updatedAt: db.serverDate()
        }});
        return { success: true };
      }
      case 'remove': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const st = await col.where({ _id: ev.id, _openid: OPENID }).remove();
        if (!(st.stats && st.stats.removed)) return { success: false, errMsg: '报价单不存在或无权删除' };
        return { success: true };
      }
      // 报价单 → 订单：复用 createOrder 主流程（服务端按授权重算价、自动 ERP 开单与通知）。
      // 只允许本人提交自己的报价单；已提交过的不能再提（避免重复下单）。
      case 'toOrder': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id, _openid: OPENID }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在或无权操作' };
        if (q.status === 'ordered') return { success: false, errMsg: '该报价单已提交过订单（' + (q.orderNo || '') + '），请勿重复提交' };
        if (!q.items || !q.items.length) return { success: false, errMsg: '报价单内没有商品' };
        // 经 cloud.callFunction 调用 createOrder 时，内层 getWXContext().OPENID 为空，
        // 必须透传真实下单人 OPENID，否则 createOrder 按空 OPENID 查用户会抛「查询参数值不能均为 undefined」。
        //
        // 幂等键（2026-11-03，审计 P1-5）：用「报价单 id」做 requestId。
        // 🚨 这里有个真实的丢单/重单窗口：createOrder 已经把单写进库了，但随后
        //    col.doc(id).update({status:'ordered'}) 因 3 秒上限/网络抖动失败 →
        //    前端显示失败 → 用户重试 → 又建一张单（两张单、两次 ERP 开单）。
        //    带上稳定不变的单据级 requestId 后，重试命中 createOrder 的查重分支，
        //    直接拿回上一张单的 orderId（duplicate:true），不会重复开单。
        const r = await cloud.callFunction({ name: 'createOrder', data: {
          items: q.items, shipTo: ev.shipTo || null,
          _callerOpenid: OPENID, requestId: 'Q' + q._id
        } });
        const rr = (r && r.result) || {};
        if (!rr.success) return { success: false, errMsg: rr.errMsg || '提交订单失败' };
        await col.doc(ev.id).update({ data: {
          status: 'ordered', orderId: rr.orderId, orderNo: rr.orderNo,
          orderedAt: db.serverDate(), updatedAt: db.serverDate()
        }});
        return { success: true, orderId: rr.orderId, orderNo: rr.orderNo, duplicate: !!rr.duplicate };
      }
      default:
        return { success: false, errMsg: '未知 action：' + (ev.action || '(空)') };
    }
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e) };
  }
};
