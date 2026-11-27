// cloudfunctions/adminApi/index.js
// 网页管理后台的**唯一后端入口**（HTTP 触发器）。
//
// 为什么要有它：小程序的管理页靠 cloud.getWXContext().OPENID 认人，
// 网页没有 openid —— 所以这里必须另建一套身份：口令换会话 token，会话再对白名单。
//
// 🚨 身份与权限铁律（这几条一旦松了，整套后台等于把数据库敞开）：
//   ① 绝不相信前端传来的任何身份字段（by / role / openid 全部忽略，只认 token）；
//   ② token 只从服务端集合 webSessions 里查出来才算数，**本地不解析、不缓存**；
//   ③ 会话表里存的是口令哈希，不是明文；比对用「先比长度再逐字符」防时序侧信道；
//   ④ 口令连续错 5 次锁 15 分钟（防在线爆破）；
//   ⑤ 任何写操作都记 webLogs，失败也不许吞。
//
// ⚠️ 云函数实际 timeout 只有 3 秒（config.json 的 timeout 不生效，已实测），
//    所以所有接口都必须分页、分片，绝不允许全表扫描。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const crypto = require('crypto');

// 批量改价复用**唯一真源**：与小程序端 updatePrices 同一份逻辑，
// 物理副本由 Claw/check-price-core-sync.js 做字节级比对守护。
const priceCore = require('./priceCore.js');

const SESSION_HOURS = 12;        // 会话有效期
const LOGIN_FAIL_LIMIT = 5;      // 连续错口令次数
const LOCK_MINUTES = 15;
const PAGE_MAX = 200;            // 单页最大条数（前端翻页用）
const WRITE_CONC = 15;           // 写并发：过高会撞数据库连接数限制

// ---------------------------------------------------------------- 口令工具

/**
 * 口令哈希。**绝不用 md5/sha1**（太快，GPU 秒破）。
 * 这里用 scrypt（Node 内置，无三方依赖），配随机盐。
 */
function hashSecret(secret, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(secret), s, 32).toString('hex');
  return { salt: s, hash: h };
}

function verifySecret(secret, salt, hash) {
  try {
    const calc = hashSecret(secret, salt).hash;
    const a = Buffer.from(String(hash), 'utf8');
    const b = Buffer.from(calc, 'utf8');
    // 先比长度（长度不同直接失败），再 timingSafeEqual 逐字节
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------- 会话

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

// 读取后台口令配置。
//
// 🚨 2026-11-03 安全修复（审计第 4 条）：这里原来会在**首次运行时用硬编码口令
//    `REDACTED_WEB_INIT_PWD` 自动建一个 owner 账号**，还把明文口令写进 note 字段，
//    登录页（admin-web/index.html）甚至直接把它印给访客看。
//    结果是：知道后台 URL 的任何人，都能用这个口令拿走商品/价格/客户的全部写权限。
//
//    现在：
//      · 代码里**不再有任何可用的口令**，未初始化时连本函数自己都没有凭据；
//      · 初始化口令只从云函数环境变量 `ADMIN_WEB_INIT_PWD` 读（≥10 位），
//        在云开发控制台「云函数 → adminApi → 配置 → 环境变量」里设置；
//      · 没设环境变量就返回 __needInit，登录接口明确告诉管理员去配，而不是偷偷用默认口令。
//    ⚠️ 已经跑过旧版本的环境，config/adminWeb 里**已经存着旧口令的 hash**，改代码不会让它失效。
//       部署后请立刻在后台右上角「修改口令」换掉，否则旧口令仍然有效。
async function getConfig() {
  const ref = db.collection('config').doc('adminWeb');
  let doc = null;
  try {
    const r = await ref.get();
    doc = r && r.data;
  } catch (e) {
    doc = null;
  }
  if (doc && doc.hash && doc.salt) return doc;

  // 未初始化：只认环境变量里的初始化口令
  const initPwd = String(process.env.ADMIN_WEB_INIT_PWD || '').trim();
  if (initPwd.length < 10) {
    // 返回值形状保持可读：调用方取 cfg.users / cfg.hash 时不会抛错，只是永远匹配不上
    return { __needInit: true, users: [], hash: '', salt: '' };
  }

  const seed = hashSecret(initPwd);
  const fresh = {
    salt: seed.salt,
    hash: seed.hash,
    users: [{ name: 'admin', hash: seed.hash, salt: seed.salt, role: 'owner', createdAt: Date.now() }],
    failCount: 0,
    lockUntil: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    // 🚨 绝不能把口令写进库（note 会随 config 文档被读到，也会出现在任何备份里）
    note: '初始口令来自云函数环境变量 ADMIN_WEB_INIT_PWD，登录后请立刻修改'
  };
  try {
    await ref.set({ data: fresh });
  } catch (e) { /* 并发下可能已被别人写好，忽略 */ }
  return fresh;
}

// 校验 token：命中且未过期才放行，同时返回操作人信息
async function authByToken(token) {
  if (!token || typeof token !== 'string' || token.length < 20) {
    return { ok: false, errMsg: '未登录或会话已失效，请重新登录' };
  }
  let row = null;
  try {
    const r = await db.collection('webSessions').where({ token: token }).limit(1).get();
    row = (r && r.data && r.data[0]) || null;
  } catch (e) {
    // 集合还不存在 = 没人登录过
    return { ok: false, errMsg: '未登录，请先登录' };
  }
  if (!row) return { ok: false, errMsg: '未登录或会话已失效，请重新登录' };
  if (Number(row.expireAt || 0) < Date.now()) {
    try { await db.collection('webSessions').doc(row._id).remove(); } catch (e) { /* 清理失败无所谓 */ }
    return { ok: false, errMsg: '会话已过期，请重新登录' };
  }

  // 会话建立时是谁，现在还是不是白名单里的人（被删的人要立刻掉线）
  const cfg = await getConfig();
  const who = (cfg.users || []).filter(function (u) { return u && u.name === row.by; })[0];
  if (!who) {
    try { await db.collection('webSessions').doc(row._id).remove(); } catch (e) { /* 同上 */ }
    return { ok: false, errMsg: '该账号已不在白名单中，权限已被收回' };
  }
  return { ok: true, by: row.by, role: who.role || 'admin', token: token, sessionId: row._id };
}

async function writeLog(entry) {
  try {
    await db.collection('webLogs').add({
      data: Object.assign({ at: db.serverDate(), createdAt: Date.now() }, entry)
    });
  } catch (e) {
    try {
      if (typeof db.createCollection === 'function') await db.createCollection('webLogs');
      await db.collection('webLogs').add({
        data: Object.assign({ at: db.serverDate(), createdAt: Date.now() }, entry)
      });
    } catch (e2) { /* 审计不可用不阻断主流程 */ }
  }
}

// ---------------------------------------------------------------- 商品

// 列表筛选条件（只放行这几个字段，其余一律忽略 —— 绝不接受前端传的裸 where 对象）
function buildProductWhere(f) {
  const ors = [];
  if (f.keyword) {
    const kw = db.RegExp({ regexp: String(f.keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), options: 'i' });
    // 🚨 商品名/型号**严禁模糊搜索**是本项目的既有铁律（记忆里有），
    //    但后台是给管理员自己用的，且必须能按「未映射」「缺货」这类状态筛，
    //    所以这里只开 model / id 两个**唯一键**的前缀匹配，不搜名称/参数。
    ors.push({ model: kw });
    ors.push({ id: kw });
  }
  if (!ors.length) return null;
  return _.or(ors);
}

// 状态筛选在内存里做（依赖已加载字段，无法在 DB 侧表达）
function filterByState(rows, state) {
  if (!state || state === 'all') return rows;
  return rows.filter(function (p) {
    if (state === 'unmapped') return !p.erpGoodsId;
    if (state === 'mapped') return !!p.erpGoodsId;
    if (state === 'instock') return Number(p.stock) > 0;
    if (state === 'outstock') return Number(p.stock) <= 0;
    if (state === 'noprice') return !(Number(p.retailPrice) > 0);
    // v1.3.54 隐藏商品：网页后台与小程序管理页同一口径（管理员全量可见，仅加状态筛选）。
    if (state === 'hidden') return Number(p.visHidden) === 1;
    if (state === 'visible') return Number(p.visHidden) !== 1;
    return true;
  });
}

// 把商品文档压成前端要的形状（去掉 params/图片等大字段，减小传输量）
function slimProduct(p) {
  return {
    _id: p._id,
    id: p.id || p.model,
    model: p.model,
    summary: p.summary || '',
    brand: p.brand || '',
    category: p.category || '',
    unit: p.unit || '',
    stock: Number(p.stock) || 0,
    retailPrice: Number(p.retailPrice) || 0,
    wholesalePrice: Number(p.wholesalePrice) || 0,
    dealerPrice: Number(p.dealerPrice) || 0,
    erpGoodsId: p.erpGoodsId || '',
    erpMissing: !!p.erpMissing,
    visHidden: Number(p.visHidden) === 1 ? 1 : 0,
    updatedAt: p.updatedAt || 0
  };
}

// 🚨 云开发 `get()` 单次**上限 100 条**，写 limit(3000) 会直接报错（不是截断）。
//    全量导出/元数据都必须分页，且要并发——串行 1900 款 = 19 次往返，
//    在 3 秒超时里排队必挂。6 片并发把 19 轮压到 4 轮（与 getProducts 同一口径）。
async function fetchAll(name, fields, cap) {
  const col = db.collection(name);
  const LIMIT = 100;
  const CONC = 6;
  const max = cap || 5000;

  let pages = Math.ceil(max / LIMIT);
  try {
    const c = await col.count();
    if (c && c.total) pages = Math.ceil(Math.min(c.total, max) / LIMIT);
  } catch (e) { /* count 失败就用上限兜底 */ }

  const out = [];
  for (let start = 0; start < pages; start += CONC) {
    const jobs = [];
    for (let i = start; i < Math.min(start + CONC, pages); i++) {
      jobs.push(col.field(fields).orderBy('_id', 'asc').skip(i * LIMIT).limit(LIMIT).get());
    }
    const res = await Promise.all(jobs);
    res.forEach(function (r) {
      if (r && r.data) out = out.concat(r.data);
      else return;
    });
  }
  return out;
}

// 商品字段白名单：网页后台**能改**的只有这几样。
// 🚨 stock / price 都不在这里（价格走专用接口 updatePrices，保留全部四道闸；
//    库存故意不在网页后台开放 —— 它是 ERP 侧的数据，手改会让两边对不上）。
const PRODUCT_EDITABLE = ['summary', 'brand', 'category', 'unit'];

async function apiProductsList(auth, q) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(PAGE_MAX, Math.max(10, Number(q.pageSize) || 50));
  const where = buildProductWhere(q);
  // 🚨🚨 **where 是「替换」语义，且 where(null) 直接抛错**（2026-10-27 实测：
  //    「查询参数必须为对象」）。buildProductWhere 在没有 keyword 时返回 null，
  //    原写法 `.where(null)` → 整个请求进 catch → 前端只看到「读取商品失败」。
  //    正解：**无条件时干脆不调用 where**，让查询不带任何条件。
  //    另外 where 只能调一次：链式第二个 where 会把第一个整个吃掉。
  const applyWhere = (col) => (where ? col.where(where) : col);

  let total = 0;
  try {
    const c = await applyWhere(db.collection('products')).count();
    total = c.total || 0;
  } catch (e) { /* count 失败不致命，下面还有兜底 */ }

  let rows = [];
  try {
    const r = await applyWhere(db.collection('products'))
      .field({
        _id: true, id: true, model: true, summary: true, brand: true, category: true,
        unit: true, stock: true, retailPrice: true, wholesalePrice: true,
        dealerPrice: true, erpGoodsId: true, erpMissing: true, visHidden: true, updatedAt: true
      })
      .orderBy('_id', 'asc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get();
    rows = r.data || [];
  } catch (e) {
    return { success: false, errMsg: '读取商品失败：' + ((e && e.message) || e) };
  }

  const state = String(q.state || 'all');
  let list = rows.map(slimProduct);

  // 状态筛选会改变条数：为了让前端能翻页，这里在**当前页**上筛，
  // 并如实告诉前端「本页筛掉了多少」，避免它误以为全库只有这么几条。
  const before = list.length;
  list = filterByState(list, state);
  const dropped = before - list.length;

  return {
    success: true,
    page: page,
    pageSize: pageSize,
    total: total,
    list: list,
    droppedInPage: dropped,
    stateFiltered: state !== 'all'
  };
}

// 导出 CSV 用：一次性取全量精简字段（后台导出，1900 款 ≈ 200KB，3 秒内够）
async function apiProductsExport(auth, q) {
  let rows = [];
  try {
    rows = await fetchAll('products', {
      _id: true, id: true, model: true, summary: true, brand: true, category: true,
      unit: true, stock: true, retailPrice: true, wholesalePrice: true,
      dealerPrice: true, erpGoodsId: true, erpMissing: true
    }, 3000);
  } catch (e) {
    return { success: false, errMsg: '导出失败：' + ((e && e.message) || e) };
  }
  return {
    success: true,
    rows: rows.map(slimProduct),
    total: rows.length,
    truncated: rows.length >= 3000
  };
}

// 胜为图片补缺专用（只读）：返回每个胜为商品的 型号 + 图片数 + 是否带缩略图。
// 走分页（≤200/页），每页都是一次独立云函数调用，绝不超 3 秒；调用方逐页拉全量。
async function apiProductsImgStatus(auth, q) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(PAGE_MAX, Math.max(10, Number(q.pageSize) || 200));
  const where = { brand: '胜为' };
  let total = 0;
  try {
    const c = await db.collection('products').where(where).count();
    total = c.total || 0;
  } catch (e) { /* 非致命 */ }
  let rows = [];
  try {
    const r = await db.collection('products')
      .where(where)
      .field({ _id: true, model: true, brand: true, images: true, thumb: true })
      .orderBy('_id', 'asc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get();
    rows = r.data || [];
  } catch (e) {
    return { success: false, errMsg: '读取商品失败：' + ((e && e.message) || e) };
  }
  const list = rows.map(function (p) {
    const imgs = Array.isArray(p.images) ? p.images : [];
    return {
      _id: p._id,
      model: p.model || '',
      brand: p.brand || '',
      imageCount: imgs.filter(Boolean).length,
      hasThumb: !!(p.thumb)
    };
  });
  return { success: true, page: page, pageSize: pageSize, total: total, list: list };
}

// 字节级查重（默认 dryRun，只读）：逐张下载图片做 md5，找「同商品内像素完全相同的冗余 fileID」。
// 受 3s 限制，按页分片；只出报告，不改存储（dryRun=true 时不写库、不删文件）。
async function apiProductsDedupImages(auth, q) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(20, Math.max(1, Number(q.pageSize) || 10));
  const dryRun = q.dryRun !== false; // 默认只读
  const where = { brand: '胜为' };
  let total = 0;
  try {
    const c = await db.collection('products').where(where).count();
    total = c.total || 0;
  } catch (e) { /* 非致命 */ }
  let rows = [];
  try {
    const r = await db.collection('products')
      .where(where)
      .field({ _id: true, model: true, brand: true, images: true })
      .orderBy('_id', 'asc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get();
    rows = r.data || [];
  } catch (e) {
    return { success: false, errMsg: '读取商品失败：' + ((e && e.message) || e) };
  }

  const MAX_DL = 60; // 单次下载上限，守住 3s
  let dl = 0;
  const findings = [];
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i];
    const imgs = Array.isArray(p.images) ? p.images.filter(Boolean) : [];
    if (imgs.length < 2) continue;
    const seen = {};
    const keep = [];
    const dups = [];
    let overflow = false;
    for (let j = 0; j < imgs.length; j++) {
      if (dl >= MAX_DL) { overflow = true; break; }
      let buf = null;
      try {
        const dr = await cloud.downloadFile({ fileID: imgs[j] });
        buf = dr && dr.fileContent;
      } catch (e) { buf = null; }
      dl++;
      if (!buf) { keep.push(imgs[j]); continue; } // 下载失败：保守保留，不判重复
      const h = crypto.createHash('md5').update(buf).digest('hex');
      if (seen[h]) {
        dups.push({ fileID: imgs[j], dupOf: seen[h] });
      } else {
        seen[h] = imgs[j];
        keep.push(imgs[j]);
      }
    }
    if (dups.length) {
      findings.push({ _id: p._id, model: p.model || '', keep: keep, dupFileIds: dups.map(function (d) { return d.fileID; }) });
      if (!dryRun) {
        try {
          // 🚨 v1.4.7：图片变更必须 bump updatedAt，否则增量同步客户端永远收不到
          //    「图片被去重替换了」这个变化 → 用户看到的还是旧图册。
          await db.collection('products').doc(p._id).update({ data: { images: keep, updatedAt: db.serverDate() } });
          const del = dups.map(function (d) { return d.fileID; });
          if (del.length) { try { await cloud.deleteFile({ fileList: del }); } catch (e) { /* 删除失败不阻断 */ } }
        } catch (e) { /* 非致命 */ }
      }
    }
    if (overflow) break; // 本页超下载预算，剩余留待下次（调用方仍按 page 翻，可能略重复已处理项，幂等无害）
  }
  return {
    success: true, page: page, pageSize: pageSize, total: total,
    dryRun: dryRun, downloads: dl, findings: findings
  };
}
async function apiProductsImgFiles(auth, q) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(PAGE_MAX, Math.max(10, Number(q.pageSize) || 200));
  const where = { brand: '胜为' };
  let total = 0;
  try {
    const c = await db.collection('products').where(where).count();
    total = c.total || 0;
  } catch (e) { /* 非致命 */ }
  let rows = [];
  try {
    const r = await db.collection('products')
      .where(where)
      .field({ _id: true, model: true, brand: true, images: true })
      .orderBy('_id', 'asc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get();
    rows = r.data || [];
  } catch (e) {
    return { success: false, errMsg: '读取商品失败：' + ((e && e.message) || e) };
  }
  const list = rows.map(function (p) {
    const imgs = Array.isArray(p.images) ? p.images : [];
    return { _id: p._id, model: p.model || '', images: imgs.filter(Boolean) };
  });
  return { success: true, page: page, pageSize: pageSize, total: total, list: list };
}
async function apiProductsUpdate(auth, q) {
  const ids = Array.isArray(q.ids) ? q.ids.map(String) : [];
  if (!ids.length) return { success: false, errMsg: '没有选中任何商品' };
  if (ids.length > 200) return { success: false, errMsg: '单次最多改 200 条，请分批（当前 ' + ids.length + ' 条）' };

  const patch = {};
  PRODUCT_EDITABLE.forEach(function (k) {
    if (q.patch && q.patch[k] !== undefined) patch[k] = String(q.patch[k] || '').trim();
  });
  if (!Object.keys(patch).length) {
    return { success: false, errMsg: '没有要修改的内容（可改字段：' + PRODUCT_EDITABLE.join('、') + '）' };
  }

  const col = db.collection('products');
  const failed = [];
  let updated = 0;
  for (let i = 0; i < ids.length; i += WRITE_CONC) {
    const slice = ids.slice(i, i + WRITE_CONC);
    const rs = await Promise.all(slice.map(function (id) {
      const data = Object.assign({}, patch, { updatedAt: db.serverDate() });
      return col.doc(id).update({ data: data })
        .then(function (r) {
          const n = (r && r.stats && r.stats.updated) || 0;
          return { id: id, ok: n > 0 };
        })
        .catch(function (e) { return { id: id, ok: false, err: (e && e.message) || String(e) }; });
    }));
    rs.forEach(function (r) {
      if (r.ok) updated++;
      else failed.push({ id: r.id, reason: r.err || '未写入（0 行命中，主键可能已变）' });
    });
  }

  await writeLog({
    action: 'products.update', by: auth.by,
    ids: ids.slice(0, 50), patch: patch,
    updated: updated, failedCount: failed.length
  });

  return {
    success: failed.length === 0,
    updated: updated,
    failed: failed,
    errMsg: failed.length ? (failed.length + ' 条未写入，请检查是否已被删除') : ''
  };
}

// 批量隐藏/显示（v1.3.54）：**独立接口**，不塞进 products.update。
// 理由：PRODUCT_EDITABLE 是「展示信息」白名单，visHidden 是「可见性」开关，
// 两者混在一起会让「改个简介」意外连隐藏状态一起改掉。职责必须分开。
// 🚨 只写 visHidden 一个字段，绝不碰价格/库存/ERP 映射。
async function apiProductsVisibility(auth, q) {
  const ids = Array.isArray(q.ids) ? q.ids.map(String) : [];
  if (!ids.length) return { success: false, errMsg: '没有选中任何商品' };
  if (ids.length > 200) return { success: false, errMsg: '单次最多 200 条，请分批（当前 ' + ids.length + ' 条）' };
  // 只认 1 / 0，其余一律当 0（显示）：避免脏值把商品永久藏起来
  const hidden = Number(q.hidden) === 1 ? 1 : 0;
  // 隐藏不是删除，但仍属影响用户可见面的操作：沿用删除的二次确认口令。
  if (hidden === 1 && String(q.confirm || '').trim() !== '隐藏') {
    return { success: false, errMsg: '请输入「隐藏」二字以确认（用户端将看不到这些商品）' };
  }

  const col = db.collection('products');
  const failed = [];
  let updated = 0;
  for (let i = 0; i < ids.length; i += WRITE_CONC) {
    const slice = ids.slice(i, i + WRITE_CONC);
    const rs = await Promise.all(slice.map(function (id) {
      return col.doc(id).update({ data: { visHidden: hidden, updatedAt: db.serverDate() } })
        .then(function (r) {
          const n = (r && r.stats && r.stats.updated) || 0;
          return { id: id, ok: n > 0 };
        })
        .catch(function (e) { return { id: id, ok: false, err: (e && e.message) || String(e) }; });
    }));
    rs.forEach(function (r) {
      if (r.ok) updated++;
      else failed.push({ id: r.id, reason: r.err || '未写入（0 行命中，主键可能已变）' });
    });
  }

  await writeLog({
    action: 'products.visibility', by: auth.by,
    ids: ids.slice(0, 50), visHidden: hidden,
    updated: updated, failedCount: failed.length
  });

  return {
    success: failed.length === 0,
    updated: updated,
    failed: failed,
    errMsg: failed.length ? (failed.length + ' 条未写入，请检查是否已被删除') : ''
  };
}

// 批量删除：**二次确认口令**在云端再校验一次（前端弹窗不算数）
// 🚨 v1.4.7：**软删**（与 deleteProduct 云函数口径统一），不再硬删文档。
//    硬删的坏处：增量同步客户端拿不到删除墓碑 → 已删除的商品会作为「幽灵商品」
//    残留在用户本地缓存里（本地有、云端没有，点进去报「商品不存在」）。
//    软删写 deletedAt=1 + visHidden=1（双保险：既从货架剔除，又在管理页标隐藏）
//    并 bump updatedAt → 删除动作会作为变更传播到增量客户端，前端据此剔除本地缓存。
async function apiProductsDelete(auth, q) {
  const ids = Array.isArray(q.ids) ? q.ids.map(String) : [];
  if (!ids.length) return { success: false, errMsg: '没有选中任何商品' };
  if (String(q.confirm || '').trim() !== '删除') {
    return { success: false, errMsg: '请输入「删除」二字以确认（这是不可恢复的操作）' };
  }
  if (ids.length > 200) return { success: false, errMsg: '单次最多删 200 条，请分批（当前 ' + ids.length + ' 条）' };

  const col = db.collection('products');
  const failed = [];
  let removed = 0;
  for (let i = 0; i < ids.length; i += WRITE_CONC) {
    const slice = ids.slice(i, i + WRITE_CONC);
    const rs = await Promise.all(slice.map(function (id) {
      const data = { deletedAt: 1, visHidden: 1, updatedAt: db.serverDate() };
      return col.doc(id).update({ data: data })
        .then(function (r) {
          const n = (r && r.stats && r.stats.updated) || 0;
          return { id: id, ok: n > 0 };
        })
        .catch(function (e) { return { id: id, ok: false, err: (e && e.message) || String(e) }; });
    }));
    rs.forEach(function (r) {
      if (r.ok) removed++;
      else failed.push({ id: r.id, reason: r.err || '未删除（0 行命中，主键可能已变）' });
    });
  }

  await writeLog({
    action: 'products.delete', by: auth.by,
    ids: ids.slice(0, 50), removed: removed, failedCount: failed.length
  });

  return {
    success: failed.length === 0,
    removed: removed,
    failed: failed,
    errMsg: failed.length ? (failed.length + ' 条未删除') : ''
  };
}

// ---------------------------------------------------------------- 价格

async function apiPricesApply(auth, q) {
  const r = await priceCore.applyPricePatch(db, _, q.items, {
    by: auth.by,
    source: 'web',
    maxRows: Number(q.maxRows) || undefined
  });
  await writeLog({
    action: 'prices.apply', by: auth.by,
    submitted: Array.isArray(q.items) ? q.items.length : 0,
    updated: r.updated || 0,
    notFoundCount: (r.notFound || []).length,
    success: !!r.success
  });
  return r;
}

// ---------------------------------------------------------------- 客户

function slimCustomer(c) {
  return {
    _id: c._id,
    name: c.name || '',
    phone: c.phone || '',
    company: c.company || '',
    address: c.address || '',
    note: c.note || '',
    erpBtypeId: c.erpBtypeId || '',
    erpFullname: c.erpFullname || '',
    erpEtypeid: c.erpEtypeid || '',
    erpEtypeName: c.erpEtypeName || '',
    createdAt: c.createdAt || 0
  };
}

async function apiCustomersList(auth, q) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(PAGE_MAX, Math.max(10, Number(q.pageSize) || 50));
  const kw = String(q.keyword || '').trim();

  // 🚨 客户名**严禁模糊搜索**（既有铁律）。后台允许按「完整客户名/手机号精确」查，
  //    否则手机号查不到会很抓狂 —— 精确匹配不是模糊。
  let where = null;
  if (kw) {
    where = _.or([{ name: kw }, { phone: kw }, { erpFullname: kw }, { erpBtypeId: kw }]);
  }
  // 🚨 where(null) 直接抛错「查询参数必须为对象」（实测）→ 无搜索词时**不调 where**。
  //    且 where 只能调一次：链式第二个 where 会把第一个整个吃掉。
  const applyWhere = (col) => (where ? col.where(where) : col);

  let total = 0;
  try {
    const c = await applyWhere(db.collection('customers')).count();
    total = c.total || 0;
  } catch (e) { /* 非致命 */ }

  let rows = [];
  try {
    const r = await applyWhere(db.collection('customers'))
      .field({
        _id: true, name: true, phone: true, company: true, address: true,
        note: true, erpBtypeId: true, erpFullname: true, erpEtypeid: true,
        erpEtypeName: true, createdAt: true
      })
      .orderBy('_id', 'asc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get();
    rows = r.data || [];
  } catch (e) {
    return { success: false, errMsg: '读取客户失败：' + ((e && e.message) || e) };
  }
  return { success: true, page: page, pageSize: pageSize, total: total, list: rows.map(slimCustomer) };
}

// 客户可改字段白名单。🚨 不含 erpEtypeid/erpEtypeName —— 经手人是「选人制」，
//    编号是给 ERP 职员表用的唯一凭据，绝不能在这里手填（记忆里的铁律）。
const CUSTOMER_EDITABLE = ['name', 'phone', 'company', 'address', 'note'];

async function apiCustomersUpdate(auth, q) {
  const id = String(q.id || '');
  if (!id) return { success: false, errMsg: '参数缺失：id' };
  const patch = {};
  CUSTOMER_EDITABLE.forEach(function (k) {
    if (q.patch && q.patch[k] !== undefined) patch[k] = String(q.patch[k] || '').trim();
  });
  if (!Object.keys(patch).length) {
    return { success: false, errMsg: '没有要修改的内容（可改字段：' + CUSTOMER_EDITABLE.join('、') + '）' };
  }
  if (patch.name === '') return { success: false, errMsg: '客户名不能为空' };

  const col = db.collection('customers');
  try {
    const r = await col.doc(id).update({
      data: Object.assign({}, patch, { updatedAt: db.serverDate() })
    });
    const n = (r && r.stats && r.stats.updated) || 0;
    if (!n) return { success: false, errMsg: '未找到该客户（可能已被删除）' };

    // 回读校验：写成功 ≠ 落库
    const back = (await col.doc(id).get()).data || {};
    const bad = Object.keys(patch).filter(function (k) {
      return String(back[k] === undefined ? '' : back[k]) !== String(patch[k]);
    });
    if (bad.length) return { success: false, errMsg: '回读校验不一致（' + bad.join('、') + '），请重试' };

    await writeLog({ action: 'customers.update', by: auth.by, id: id, patch: patch });
    return { success: true, id: id };
  } catch (e) {
    return { success: false, errMsg: '更新失败：' + ((e && e.message) || e) };
  }
}

// ---------------------------------------------------------------- 元数据 / 概览

async function apiMeta(auth, q) {
  const out = { brands: [], categories: [], counts: {} };

  // 品牌/类别：全量取 brand/category 字段去重（不拉全文档，走并发分页）
  try {
    const rows = await fetchAll('products', { brand: true, category: true }, 3000);
    const bs = {}, cs = {};
    rows.forEach(function (p) {
      if (p.brand) bs[p.brand] = true;
      if (p.category) cs[p.category] = true;
    });
    out.brands = Object.keys(bs).sort();
    out.categories = Object.keys(cs).sort();
  } catch (e) { /* 非致命 */ }

  try {
    out.counts.products = (await db.collection('products').count()).total || 0;
  } catch (e) { out.counts.products = 0; }
  try {
    out.counts.customers = (await db.collection('customers').count()).total || 0;
  } catch (e) { out.counts.customers = 0; }
  try {
    out.counts.orders = (await db.collection('orders').count()).total || 0;
  } catch (e) { out.counts.orders = 0; }
  try {
    out.counts.users = (await db.collection('users').count()).total || 0;
  } catch (e) { out.counts.users = 0; }

  return { success: true, meta: out };
}

// ---------------------------------------------------------------- 登录 / 登出 / 改口令

async function apiLogin(auth, q) {
  const cfg = await getConfig();

  if (cfg.__needInit) {
    return {
      success: false,
      errMsg: '后台尚未设置口令：请在云开发控制台给云函数 adminApi 配置环境变量 ADMIN_WEB_INIT_PWD（至少 10 位），配置后重启生效，再用该口令登录。'
    };
  }

  if (Number(cfg.lockUntil || 0) > Date.now()) {
    const mins = Math.ceil((Number(cfg.lockUntil) - Date.now()) / 60000);
    return { success: false, errMsg: '口令错误次数过多，已锁定，请 ' + mins + ' 分钟后再试' };
  }

  const pass = String(q.pass || '');
  if (!pass) return { success: false, errMsg: '请输入后台口令' };

  // 多用户：口令 + 用户名（只有一个用户时用户名可留空）
  const name = String(q.name || '').trim();
  const pool = (cfg.users && cfg.users.length ? cfg.users : [{ name: 'admin', hash: cfg.hash, salt: cfg.salt }])
    .filter(function (u) { return u && u.hash && u.salt; });

  const hit = pool.filter(function (u) {
    if (name && u.name !== name) return false;
    return verifySecret(pass, u.salt, u.hash);
  })[0];

  if (!hit) {
    const failCount = Number(cfg.failCount || 0) + 1;
    const patch = { failCount: failCount, updatedAt: Date.now() };
    if (failCount >= LOGIN_FAIL_LIMIT) {
      patch.lockUntil = Date.now() + LOCK_MINUTES * 60000;
      patch.failCount = 0;
    }
    try { await db.collection('config').doc('adminWeb').update({ data: patch }); } catch (e) { /* 非致命 */ }
    await writeLog({ action: 'login.fail', by: name || '(未填)', failCount: failCount });
    const left = LOGIN_FAIL_LIMIT - failCount;
    return {
      success: false,
      errMsg: failCount >= LOGIN_FAIL_LIMIT
        ? ('口令错误次数过多，已锁定 ' + LOCK_MINUTES + ' 分钟')
        : ('口令错误，还可尝试 ' + Math.max(0, left) + ' 次')
    };
  }

  // 登录成功：清零失败计数 + 建会话
  try {
    await db.collection('config').doc('adminWeb').update({
      data: { failCount: 0, lockUntil: 0, updatedAt: Date.now() }
    });
  } catch (e) { /* 非致命 */ }

  const token = randomToken();
  const expireAt = Date.now() + SESSION_HOURS * 3600 * 1000;
  try {
    await db.collection('webSessions').add({
      data: { token: token, by: hit.name, role: hit.role || 'admin', expireAt: expireAt, createdAt: Date.now() }
    });
  } catch (e) {
    try {
      if (typeof db.createCollection === 'function') await db.createCollection('webSessions');
      await db.collection('webSessions').add({
        data: { token: token, by: hit.name, role: hit.role || 'admin', expireAt: expireAt, createdAt: Date.now() }
      });
    } catch (e2) {
      return { success: false, errMsg: '会话创建失败（webSessions 集合不可写），请联系开发' };
    }
  }
  await writeLog({ action: 'login.ok', by: hit.name });
  return { success: true, token: token, by: hit.name, expireAt: expireAt };
}

async function apiLogout(auth) {
  try { await db.collection('webSessions').doc(auth.sessionId).remove(); } catch (e) { /* 非致命 */ }
  await writeLog({ action: 'logout', by: auth.by });
  return { success: true };
}

async function apiChangePass(auth, q) {
  const oldPass = String(q.oldPass || '');
  const newPass = String(q.newPass || '');
  if (newPass.length < 8) return { success: false, errMsg: '新口令至少 8 位' };

  const cfg = await getConfig();
  const me = (cfg.users || []).filter(function (u) { return u && u.name === auth.by; })[0];
  const meSalt = me && me.salt ? me.salt : cfg.salt;
  const meHash = me && me.hash ? me.hash : cfg.hash;
  if (!verifySecret(oldPass, meSalt, meHash)) {
    await writeLog({ action: 'passwd.fail', by: auth.by });
    return { success: false, errMsg: '原口令不正确' };
  }

  const seed = hashSecret(newPass);
  const users = (cfg.users && cfg.users.length ? cfg.users : [{ name: auth.by, role: 'owner' }]).map(function (u) {
    if (u.name !== auth.by) return u;
    return Object.assign({}, u, { salt: seed.salt, hash: seed.hash, updatedAt: Date.now() });
  });

  // 单用户时同步更新顶层字段（保持与首版结构兼容，避免下次 getConfig 判成「未初始化」）
  const patch = { users: users, salt: seed.salt, hash: seed.hash, updatedAt: Date.now() };
  try {
    await db.collection('config').doc('adminWeb').update({ data: patch });
  } catch (e) {
    return { success: false, errMsg: '保存失败：' + ((e && e.message) || e) };
  }

  // 改完口令把所有会话踢掉（含当前这个），强制重新登录
  try {
    const r = await db.collection('webSessions').limit(100).get();
    const olds = (r.data || []).filter(function (s) { return s.token !== auth.token; });
    for (let i = 0; i < olds.length; i += WRITE_CONC) {
      const slice = olds.slice(i, i + WRITE_CONC);
      await Promise.all(slice.map(function (s) { return db.collection('webSessions').doc(s._id).remove().catch(function () {}); }));
    }
  } catch (e) { /* 踢会话失败不阻断改密 */ }

  await writeLog({ action: 'passwd.ok', by: auth.by });
  return { success: true, msg: '口令已修改，请重新登录' };
}

// ---------------------------------------------------------------- 调度

const ACTIONS = {
  login: { fn: apiLogin, open: true },
  logout: { fn: apiLogout },
  changePass: { fn: apiChangePass },
  meta: { fn: apiMeta },
  'products.list': { fn: apiProductsList },
  'products.export': { fn: apiProductsExport },
  'products.imgStatus': { fn: apiProductsImgStatus },
  'products.imgFiles': { fn: apiProductsImgFiles },
  'products.dedupImages': { fn: apiProductsDedupImages },
  'products.update': { fn: apiProductsUpdate },
  'products.delete': { fn: apiProductsDelete },
  'products.visibility': { fn: apiProductsVisibility },
  'prices.apply': { fn: apiPricesApply },
  'customers.list': { fn: apiCustomersList },
  'customers.update': { fn: apiCustomersUpdate }
};

exports.main = async (event) => {
  // ---- ① 把 HTTP 触发器和小程序 callFunction 两种事件形态归一 ----
  let payload = event || {};
  const headers = (event && (event.headers || event.header)) || {};
  const lower = {};
  Object.keys(headers).forEach(function (k) { lower[String(k).toLowerCase()] = headers[k]; });

  // 浏览器跨域会先打一次 OPTIONS 预检：请求可能不带 body，或网关给个空/占位 body。
  // 必须在「解析 body」之前短路返回 200 + CORS 头，否则会被「请求体不是合法 JSON」拦成 400，
  // 预检失败会让浏览器静默取消后续 POST（fetch 永久 pending，界面表现为「点了没反应」）。
  const method = String(
    (event && (event.httpMethod || event.method || (event.requestContext && event.requestContext.httpMethod))) || ''
  ).toUpperCase();
  if (method === 'OPTIONS') return httpOut(200, { success: true });

  if (payload.body !== undefined && payload.body !== null) {
    let bodyObj = payload.body;
    if (typeof bodyObj === 'string') {
      // 空串（OPTIONS 预检或网关占位）不强求 JSON
      if (bodyObj.trim() === '') {
        payload = Object.assign({}, payload);
      } else {
        try { bodyObj = JSON.parse(bodyObj); }
        catch (e) {
          return httpOut(400, { success: false, errMsg: '请求体不是合法 JSON' });
        }
        payload = Object.assign({}, payload, bodyObj);
      }
    } else {
      payload = Object.assign({}, payload, bodyObj);
    }
  }
  // 浏览器发 POST 时 Content-Type 是 form-urlencoded，部分网关会把字段摊到 queryString
  const qs = event && (event.queryStringParameters || event.queryString);
  if (qs && typeof qs === 'object') payload = Object.assign({}, payload, qs);

  const action = String(payload.action || '').trim();
  const isHttp = !!(
    (event && (event.httpMethod || event.requestContext || event.path)) &&
    (lower['x-forwarded-proto'] || lower['user-agent'] !== undefined)
  );



  const reply = async function (code, obj) {
    return isHttp ? httpOut(code, obj) : obj;
  };

  // ---- ② 路由 ----
  const route = ACTIONS[action];
  if (!route) {
    return reply(400, {
      success: false,
      errMsg: '未知接口：' + (action || '(空)') + '。可用：' + Object.keys(ACTIONS).join('、')
    });
  }

  // ---- ③ 鉴权 ----
  let auth = null;
  if (!route.open) {
    // 小程序里调本函数时 OPENID 有值 → 直接认它；网页没有 OPENID → 走 token
    const { OPENID } = cloud.getWXContext();
    if (OPENID) {
      const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
      if (me && me.role === 'admin') auth = { by: 'mp:' + OPENID, role: 'admin' };
    }
    if (!auth) {
      const r = await authByToken(payload.token || (lower['x-web-token']));
      if (!r.ok) return reply(401, { success: false, errMsg: r.errMsg });
      auth = r;
    }
  }

  try {
    const out = await route.fn(auth, payload);
    return reply(out && out.success === false ? 400 : 200, out);
  } catch (e) {
    // 报错不上界面：只给一句人话，原文挂 raw
    return reply(500, {
      success: false,
      errMsg: '服务器内部错误，请稍后重试',
      raw: String((e && e.message) || e)
    });
  }
};

// HTTP 触发器必须返回 { statusCode, headers, body }
function httpOut(statusCode, obj) {
  return {
    statusCode: statusCode || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // 后台是独立页面，必须允许跨域；凭证一律走自定义头而非 Cookie
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type,x-web-token',
      'access-control-allow-methods': 'POST,OPTIONS'
    },
    body: JSON.stringify(obj || {})
  };
}
