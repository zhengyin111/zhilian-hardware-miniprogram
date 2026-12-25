// cloudfunctions/getProducts/index.js
// 按账号身份下发商品：零售价公开；工程商/经销商价仅授权后返回（前端无法越权看到）
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 型号归一化：库存快照键、价档窄带的库存标识都按它对齐（原来定义在 handle 里，见下方注释）。
const normKey = (m) => String(m == null ? '' : m).trim().toLowerCase()
  .replace(/[\s_]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');

// ── 价档窄带「预生成快照」（v1.5.72）─────────────────────────────────
// 🚨 背景（2026-12-10 数据库读请求超限 OutOfReadRequestQuota）：
//    增量分支要给授权账号补一条覆盖全表的价档窄带，原来是**每次增量都扫一遍 products 全表**：
//    100 条/页 × 31 页 ≈ 31 次读。它比增量查询本身贵 10 倍，而管理员（needBand 恒真）
//    每次冷启动都要付这一趟 —— 这是读请求被放大的第二大来源。
//    现在把窄带的**原料**预生成成一个文档（config/priceBand），增量时只读 1 次；
//    只有在「商品在快照之后被改过」或「快照超过 24h」时才重扫一次并顺手重建。
//    delta 里变更商品本来就会带上最新两档价，且 mergeDelta 在 applyTierBand **之后**执行，
//    所以「改过的商品」永远以 delta 为准，快照只负责没改过的存量 —— 这正是它能被缓存的前提。
//
// 原料行（定死，与前端行格式无关）：[主键, 品牌下标, 成本价|null, 经销商价|null, 库存键, 隐藏标记0|1]
//   · 主键用 p.id || p._id，必须与 buildItem / 前端 merge 同口径，否则前端按 id 匹配不上；
//   · 品牌用下标存：3086 款能省下四成体积；
//   · 库存键（归一化 model）预先算好：库存标识每轮都变，按调用现算，不落盘；
//   · 隐藏标记（v1.5.74）：这份快照**所有账号共用**，所以扫描条件必须放宽到全部未删除商品；
//     于是「隐藏商品」的价档也会进快照 —— 不能只靠「前端内存里没有这个 id 所以匹配不上」兜底，
//     服务端就该不下发。第 6 位记 visHidden，materializeBand 里对非管理员整行丢掉。
const BAND_DOC_ID = 'priceBand';
const BAND_DOC_VERSION = 2;   // 行格式版本：v2 = 行尾多了「隐藏标记」位。旧快照必须重建
const BAND_TTL = 24 * 60 * 60 * 1000;   // 兜底：即便水位判断漏了，一天也会重建一次
let _configColReady = false;

async function readBandDoc() {
  try {
    const d = (await db.collection('config').doc(BAND_DOC_ID).get()).data;
    if (!d || !Array.isArray(d.rows) || !d.rows.length) return null;
    // 行里存的是品牌**下标**，brands 表缺了就会把所有品牌解析成 ''（经销商价整片不给，
    // 不是越权但等于功能坏了）→ 当作不可用，重建。
    if (!Array.isArray(d.brands)) return null;
    // 🚨 版本对不上必须重建：v1 的行没有第 6 位（隐藏标记），拿来做非管理员过滤等于不过滤，
    //    隐藏商品的价档会照常下发。宁可重扫一次，也不能让防护形同虚设。
    if (Number(d.v) !== BAND_DOC_VERSION) return null;
    return d;
  } catch (e) { return null; }
}

async function saveBandDoc(fresh) {
  // 🚨 config 集合不存在时 set 会**静默失败**（这里 catch 吞掉）→ 快照永远写不进去、
  //    每次增量都重扫全表 = 优化彻底失效，且没有任何报错可看。建集合用独立 try（v1.5.73 教训）。
  if (!_configColReady) {
    try { await db.createCollection('config'); } catch (e) { /* 已存在 */ }
    _configColReady = true;
  }
  try {
    await db.collection('config').doc(BAND_DOC_ID).set({
      data: {
        v: BAND_DOC_VERSION,
        rows: fresh.rows, brands: fresh.brands, at: fresh.at,
        n: fresh.rows.length, complete: true
      }
    });
  } catch (e) { /* 写入失败：本口气已算好，只是下次还得重扫一次 */ }
}

// 水位：快照建成之后有没有商品被改过。1 次读（limit 1），比扫全表便宜得多。
// ⚠️ 只查 Date 桶：现行写入口（saveProduct / 改价 / 导入 / 删除 / 隐藏）都写 db.serverDate()；
//    历史数字型 updatedAt 早已不再变动，忽略无风险。
// ⚠️ 查不出来（失败）一律当「过期」→ 重扫。宁可多扫一次，也不能下发过期价档。
async function bandStale(doc) {
  const at = Number(doc && doc.at) || 0;
  if (!at || (Date.now() - at) > BAND_TTL) return true;
  try {
    // 🚨 v1.5.74：水位比较要留**时钟余量**。at 是云函数本地 Date.now()，
    //    而 updatedAt 是数据库服务器的 serverDate()。云函数时钟比 DB 快几秒时，
    //    「扫描开始之后被改的商品」时间戳会小于 at，水位查不出来 → 快照被判「新鲜」→
    //    价格停在旧值（最长 24 小时，只靠 BAND_TTL 兜底）。往回放宽 5 秒覆盖这点偏差，
    //    代价只是「扫描前 5 秒内改过的商品」会多触发一次重建（改价是低频操作）。
    const r = await db.collection('products')
      .where({ updatedAt: _.gt(new Date(at - 5000)) })
      .field({ _id: true }).limit(1).get();
    return !!((r && r.data && r.data.length));
  } catch (e) { return true; }
}

// 扫全表生成原料（原 fetchTierBand 的扫描部分，条件放宽到「所有未删除商品」，
// 因为这份快照由所有账号共用；隐藏/已删商品的原料行不会被下发，也不会被前端匹配到）。
async function scanBandRows() {
  const at = Date.now();        // 水位用**开始时间**：扫描期间被改的商品下次必定触发重建
  const LIMIT = 100;
  // 🚨 并发 6（原来是 12）：这条路径只在「刚改过商品」时才跑，跑得稳比跑得快重要 ——
  //    并发太高会撞 3 秒客户端上限，反而把整次增量打成失败、前端降级成更贵的全量同步。
  const CONC = 6;
  const MAX_PAGES = 80;         // 安全阀：最多 8000 条
  const col = db.collection('products').where({ deletedAt: _.exists(false) });
  const rows = [];
  const brands = [];
  const brandIdx = {};
  let complete = false;
  for (let start = 0; start < MAX_PAGES; start += CONC) {
    const jobs = [];
    for (let i = start; i < Math.min(start + CONC, MAX_PAGES); i++) {
      jobs.push(col
        .field({ _id: true, id: true, model: true, brand: true, wholesalePrice: true, dealerPrice: true, visHidden: true })
        .orderBy('_id', 'asc').skip(i * LIMIT).limit(LIMIT).get());
    }
    const parts = await Promise.all(jobs);
    let got = 0;
    parts.forEach(function (r) {
      const d = (r && r.data) || [];
      got += d.length;
      for (let k = 0; k < d.length; k++) {
        const p = d[k];
        if (!p) continue;
        const key = p.id || p._id;
        if (!key) continue;
        const b = p.brand || '';
        if (brandIdx[b] == null) { brandIdx[b] = brands.length; brands.push(b); }
        const w = (p.wholesalePrice != null && isFinite(Number(p.wholesalePrice))) ? Number(p.wholesalePrice) : null;
        const dl = (p.dealerPrice != null && isFinite(Number(p.dealerPrice))) ? Number(p.dealerPrice) : null;
        rows.push([key, brandIdx[b], w, dl, normKey(p.model), (p.visHidden === 1 ? 1 : 0)]);
      }
    });
    if (got < LIMIT * CONC) { complete = true; break; }   // 不满一批 = 已到末尾
  }
  return { rows: rows, brands: brands, complete: complete, at: at };
}

// 把共用原料按**本账号该看的档位**裁成窄带（口径与旧 fetchTierBand 逐条同源）：
// 行格式 [主键, 成本价|null, 经销商价|null, 库存标识 'in'|'out'|'']。
function materializeBand(fresh, env) {
  const rows = (fresh && fresh.rows) || [];
  const brands = (fresh && fresh.brands) || [];
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r[0]) continue;
    // 🚨 v1.5.74：隐藏商品（visHidden=1）对非管理员**整行不下发**。
    //    共用快照的扫描条件放宽到了全部未删除商品，隐藏商品的价档也在里面；
    //    只靠「前端内存里没有这个 id 匹配不上」是防御纵深不足 —— 服务端就该不给。
    if (r[5] === 1 && !env.isAdmin) continue;
    const brand = brands[r[1]] || '';
    let w = null, dl = null;
    if (env.bandNeedCost && r[2] != null) w = r[2];
    if (env.bandNeedDealer && r[3] != null) {
      // 经销商价按品牌放通（管理员全品牌）——与 buildItem 逐字同口径
      const ok = env.isAdmin || env.dealerAll || (env.auth.dealer && brand && env.dealerBrands.indexOf(brand) >= 0);
      if (ok) dl = r[3];
    }
    let st = '';
    if (env.bandNeedStock && env.stockMap) {
      const rec = env.stockMap[r[4]];
      st = (rec && Number(rec.qty) > 0) ? 'in' : 'out';
    }
    out.push([r[0], w, dl, st]);
  }
  return out;
}

async function handle(event) {
  const t0 = Date.now();   // 总耗时：诊断用（是否贴着函数超时线在跑）
  const { OPENID } = cloud.getWXContext();
  const { categoryId, productId } = event;

  // ── 增量同步（v1.4.7）──：since>0 表示「只拉 since 之后变更过的商品」。
  // 冷启动已有全量缓存时走这条路，只补 delta，避免每次打开都全量回源（~8s）。
  const SYNC_SLACK = 5000;   // 容时钟漂移：查询放宽 5s，重发少量已见项无害（merge 幂等）
  const INCR_CAP = 1000;       // 单次增量上限：超过说明大批量变更，降级全量
  const since = Number(event.since) || 0;
  const incremental = since > 0;

  // 1. 身份：集合可能尚未初始化（首次启动 initData 未跑成功），
  //    此时按访客处理，不让整个请求失败。
  let auth = { wholesale: false, dealer: false };
  let dealerBrands = [];
  let isAdmin = false;
  let dealerAll = false;   // 经销商已授权但未放通具体品牌 → 按全品牌下发
  let showStock = false;   // 需求③：仅授权用户下发库存状态（有货/无货）
  // v1.8.63：库存「详细数量」只给超管 + 平台管理员（其他人只给 有货/无货）
  let canSeeStockNum = false;
  let dbReady = true;
  let usersErr = '';       // 身份读失败原因（诊断用；不影响商品下发）
  try {
    const uRes = await db.collection('users').where({ _openid: OPENID }).get();
    const u = uRes.data[0];
    if (u) {
      auth = u.pricesAuthorized || auth;
      dealerBrands = auth.dealerBrands || [];
      // v1.6.11：超管（平台所有者）才享受 admin 的全品牌直通 / 隐藏商品可见 / 库存恒开；
      // 普通平台管理员档（admin）与普通员工同口径走 pricesAuthorized。
      let isSuper = u.isSuper === true;
      if (!isSuper && u.role === 'admin') {
        try {
          const sr = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
          const sd = sr && sr.data; const sdoc = Array.isArray(sd) ? sd[0] : sd;
          if (sdoc && Array.isArray(sdoc.openids) && sdoc.openids.indexOf(OPENID) >= 0) isSuper = true;
        } catch (e) { /* 无配置 */ }
      }
      if (!isSuper && u.role === 'admin') {
        // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底：admin 视为超管（避免管理员看不到隐藏/全品牌价）
        try {
          const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
          const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
          const hasList = pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0;
          let hasAny = hasList;
          if (!hasAny) {
            const su = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
            hasAny = !!(su && (su.data || []).length > 0);
          }
          // v1.6.19：只有整个系统唯一 admin 才兜底成超管；多 admin 时（你+员工）不再把员工当超管
          if (!hasAny) {
            const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
            const ids = (allA.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
            if (ids.length === 1 && (ids[0] === OPENID || ids[0] === openid)) isSuper = true;
            else if (ids.length > 1 && ids.indexOf(OPENID || openid) >= 0) {
              // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）
            }
          }
        } catch (e) { /* 忽略 */ }
      }
      isAdmin = isSuper;
      // v1.8.63：库存数量可见 = 超管（isSuper）或 平台管理员（users.role === 'admin'）。
      //   平台管理员不是 isSuper，但需求口径里和超管一起能看详细数量。
      const _isPlatformAdmin = !isSuper && String(u.role || '') === 'admin';
      canSeeStockNum = isSuper || _isPlatformAdmin;
      showStock = isSuper || !!auth.showStock;   // 超管恒可见；其他按授权看 pricesAuthorized.showStock

      // 🚨 角色即权限（与 login 云函数同口径，纯加法）：
      // 价目权限存在 users.pricesAuthorized，历史数据里存在「改了 role 却没同步它」的账号，
      // 那会导致工程商在这条链路上被判成无权限 → 不下发 wholesalePrice →
      // 商品卡只剩零售价一档，与管理员看到的三档价完全不同。这里按角色兜底补齐。
      if (isSuper) {
        auth.wholesale = true;
        auth.dealer = true;
      } else if (u.role === 'admin') {
        // v1.6.11：普通 admin 档按自己的价目授权（adminSetPerm / 公司页设的档）来；
        // 历史上从未配过价目授权的 admin（wholesale/dealer 皆空）至少给成本价。
        if (!auth.wholesale && !auth.dealer) auth.wholesale = true;
      } else if (u.role === 'wholesaler') {
        auth.wholesale = true;                       // 工程商：成本价
      } else if (u.role === 'dealer') {
        auth.wholesale = true;
        auth.dealer = true;                          // 经销商：成本价 + 经销商价
        if (!dealerBrands.length) dealerAll = true;  // 未放通品牌 → 全品牌（否则一档都看不到）
      }
    }
  } catch (e) {
    // 🚨 身份读失败**不能**把商品一起判死：原先这里置 dbReady=false，
    //    于是 users 集合一抖动，商品列表就整片空白，页面还显示「库里暂无商品」——
    //    把「没读到」说成了「没有数据」。这里保持 dbReady 不变，身份缺失按访客算（只是少下发价档）。
    usersErr = String((e && e.message) || e);
  }

  // 型号归一化：库存快照键（buildItem 与下方 stock 后处理都要用）。
  // 🚨 已提到模块顶层（v1.5.72）：价档窄带的预生成快照也要用它算库存键，两处必须逐字一致，
  //    分两份写迟早会漂移 → 库存标识整片对不上。

  // 3. 库存快照（仅 showStock 用户）—— **提前加载**：增量分支的「价档窄带」也要用它。
  //    原来这段在商品列表分支之后，导致增量分支拿不到库存 → 窄带里库存标识全空。
  //
  // 🚨🚨 **管理员不再加载快照**（v1.5.5，这是「管理员只出来 500 款、普通用户却正常」的真凶）：
  //    erpStock.snapshot 是一个装着全库 3000+ 款库存的**单文档**（几百 KB）。原来只要
  //    showStock 为真就在**每一次** getProducts 调用里读它；管理员 showStock 恒为 true，
  //    于是冷启动那几十次续拉分页**每一次都多扛一次大文档 IO** → 并发下撞 3 秒超时
  //    → 单页失败 → 续拉中断 → 永远停在首屏那几百条。普通用户 showStock=false，一次都不读，
  //    同一份代码他们就能拉全 —— 这正好解释了「用户端正常、管理员只有 500」。
  //    ⚠️ 管理员**根本用不到它**：下方 list 映射里 `if (!stockMap || isAdmin) return p`，
  //       管理员的 stockStatus 本来就不挂（他们看首页那套 ERP 数字库存）；
  //       页面显示的「库存快照 15:08」来自前端 loadStock()，与 stockUpdatedAt 无关（全项目无人读它）。
  let stockMap = null;
  let stockUpdatedAt = 0;
  // v1.8.63：有货/无货 对所有人下发（原来只有 showStock 授权用户才有）。
  //   非管理员（含访客、工程商、经销商、公司管理员等）都需要读快照 → 加载条件改为 !isAdmin。
  //   超管不读快照（走首页 loadStock 数字库存）；平台管理员也不读（他也要看数字）。
  if (dbReady && !isAdmin && !canSeeStockNum) {
    try {
      const snap = (await db.collection('erpStock').doc('snapshot').get().catch(() => null));
      stockMap = (snap && snap.data && snap.data.map) || {};
      stockUpdatedAt = (snap && snap.data && snap.data.updatedAt) || 0;
    } catch (e) { stockMap = {}; }
  }

  // ── 价档窄带（v1.4.7 新增）──
  // 为什么要单独一条窄带：
  //   客户端磁盘缓存**不落盘成本价/经销商价**（铁律：换账号也能从 storage 翻出来 = 越权），
  //   所以冷启动后内存里**没有价档基线**。若只回「今天改过的那几款」，合并后
  //   其余 3000 款就只剩零售价 → 授权用户（工程商/经销商/管理员）看到的价档全是错的，
  //   还会一路传导到购物车与报价单（utils/cart.js 取 auth.priceForRole 的结果）。
  //   窄带只带「主键 + 成本价 + 经销商价 + 库存标识」，体积约为商品全量的 1/10
  //   （3086 款约 140KB，商品全量瘦身包 1438KB），和 delta **同一次调用**返回。
  //   ⚠️ 窄带只在**内存**里用，落盘仍走 _slimProduct（只留零售价），铁律不破。
  //   ⚠️ 只按**本账号该看的档位**下发：没权限的档位连数据都不出现在响应里
  //      （零售访客 → 一条都不回，连全表都不扫）。
  //   行格式（定死，前端按位置读）：[主键, 成本价|null, 经销商价|null, 库存标识''|'in'|'out']
  const bandNeedCost = !!auth.wholesale;
  const bandNeedDealer = !!(isAdmin || dealerAll || (auth.dealer && dealerBrands.length));
  // v1.8.63：价档窄带里的库存标识（in/out）现在对所有人下发（原来只给 showStock 授权用户）
  const bandNeedStock = !isAdmin;
  const needBand = bandNeedCost || bandNeedDealer || bandNeedStock;
  const fetchTierBand = async function () {
    // 🚨 v1.5.72：这里是读请求爆炸的第二处。原来**每次增量**都扫一遍 products 全表（31 次读）。
    //    现在优先读预生成快照（1 次读），只有商品在快照之后被改过才重扫并重建。
    //    ⚠️ 任何一环出问题（文档不存在/无权限/损坏）都退回逐次扫全表 ——
    //      优化绝不能变成「价档丢了」：授权用户看到空价档比慢更严重。
    const env = {
      bandNeedCost: bandNeedCost, bandNeedDealer: bandNeedDealer, bandNeedStock: bandNeedStock,
      isAdmin: isAdmin, dealerAll: dealerAll, auth: auth, dealerBrands: dealerBrands, stockMap: stockMap
    };
    try {
      const doc = await readBandDoc();
      if (doc && !(await bandStale(doc))) {
        return materializeBand(doc, env);
      }
      // 快照过期/缺失 → 重扫一次（只在「刚改过商品」时发生），顺带重建给后面的调用用
      const fresh = await scanBandRows();
      if (fresh.complete && fresh.rows.length) await saveBandDoc(fresh);
      return materializeBand(fresh, env);
    } catch (e) {
      console.warn('[getProducts] 价档快照不可用，退回扫全表：' + ((e && e.message) || String(e)));
      const fallback = await scanBandRows();
      return materializeBand(fallback, env);
    }
  };

  // 单品瘦身（列表模式）：增量与全量共用同一份，保证前端 merge 主键一致。
  // 软删除标记：deletedAt 为真 → 返回删除标记，前端据此从本地缓存剔除（不下发完整商品）。
  // isDetail=true 时返回完整图册 + 参数（详情页用），否则只留首图/缩略图（列表省流量）。
  const buildItem = (p, isDetail) => {
    if (p && p.deletedAt) {
      return { id: p.id || p._id, model: p.model || '', deletedAt: 1 };
    }
    const item = {
      id: p.id || p._id,
      name: p.name,
      model: p.model,
      categoryId: p.categoryId || '',
      brand: p.brand || '',
      summary: p.summary,
      unit: p.unit || '',
      // v1.8.63：库存数量只给「超管 / 平台管理员」（canSeeStockNum）；其他人不下发数字
      //   （原来 stock: p.stock || 0 对所有人返回，等于把详细库存明晃晃发给了访客）。
      stock: canSeeStockNum ? (p.stock || 0) : undefined,
      retailPrice: p.retailPrice,
      pinned: p.pinned === 1 ? 1 : 0,
      pinOrder: Number(p.pinOrder) || 0,
      visHidden: p.visHidden === 1 ? 1 : 0
    };
    if (isDetail) {
      item.images = p.images || [];
      item.params = p.params || [];
    } else {
      // 列表只拉缩略图（300px WebP），大幅省云存储流量；详情页走 productId 单查拿原图。
      // thumb 缺失时回落 images[0]（老数据/CDN 直链），保证卡片永远有图。
      item.images = (p.images && p.images.length) ? [p.images[0]] : [];
      item.thumb = p.thumb || '';
    }
    if (auth.wholesale) item.wholesalePrice = p.wholesalePrice;
    // 经销商价按品牌放通：仅当该商品品牌在放通列表内才下发经销商价
    // 管理员全品牌放通，不受 dealerBrands 快照限制（新导入品牌也能即时看到）
    if (isAdmin || dealerAll || (auth.dealer && p.brand && dealerBrands.indexOf(p.brand) >= 0)) {
      item.dealerPrice = p.dealerPrice; // 仅本人可见，不下发给对外单据
    }
    return item;
  };

  // 2. 商品列表：集合不存在时返回空列表 + dbReady:false，
  //    由前端 services/product.js 兜底，页面不会是空白。
  let list = [];
  let tierBand = null;   // 价档窄带（v1.4.7）：与 delta 同一次调用返回，只在内存里用
  let dbErr = '';       // 商品集合读失败原因（随 diag 回传 → 页面显示「读取失败」而不是「没有数据」）
  let scanMs = 0;       // 本次扫描耗时（诊断用：判断是否贴着超时线跑）
  let hasMore = false;  // 分页模式下是否还有下一页
  // 🚨🚨 服务端商品总数（v1.5.4）：前端唯一的「完整性标尺」。
  //    背景：大目录全量模式只下发前 FULL_CAP=500 条 + hasMore，余量靠前端 skip 续拉。
  //    一旦某次续拉失败（并发请求被限流/超时，前端 .catch 后当成「拉完了」），
  //    磁盘基线就被写成 500 条，之后每次冷启动走「增量」→ 在 500 条上合并 → **永远 500 款**，
  //    而且不会自愈（增量路径没有任何「应该有 3000 条」的参照）。
  //    把总数回传后，前端就能发现「我只有 500，但服务端有 3086」→ 立刻改走全量。
  //    ⚠️ 口径必须与 list 一致：非管理员要排除 visHidden=1，否则管理员隐藏的商品会让
  //       前端误判「永久不完整」→ 每次冷启动都白跑一遍全量。
  let totalCount = 0;
  // 总数统计（口径与 list 一致）。失败返回 0 —— 前端见到 0 就明确「不做完整性校验」，
  // 绝不拿 0 当「服务端没有商品」去清空列表。
  const countTotal = async function () {
    try {
      const conds = [{ deletedAt: _.exists(false) }];
      if (!isAdmin) conds.push({ visHidden: _.neq(1) });
      const c = await db.collection('products')
        .where(conds.length === 1 ? conds[0] : _.and(conds)).count();
      return Number(c && c.total) || 0;
    } catch (e) { return 0; }
  };
  // v1.3.54：隐藏商品的过滤条件是否降级失效（过滤后查不到 → 去掉条件重跑成功）。
  // 为 true 说明用户端**仍能看到本该隐藏的商品**，页面必须提示，不能默默吞掉。
  let visFilterDegraded = false;
    if (dbReady) {
      const scanT0 = Date.now();
      try {
        let rows = [];
        const MAX_SKIP = 20000;   // 安全阀（增量与全量共用）
        if (incremental) {
          // ── 增量分支：只取 since 之后「改过」的商品 ──
          // 🚨🚨 **类型分桶**（v1.4.7 修正，致命）：products.updatedAt 全部由
          //    db.serverDate() 写入 = **Date 类型**。云开发（MongoDB 内核）的比较操作符
          //    只与**同 BSON 类型**的值比较 → `_.gt(数字)` 与 Date 字段永不相等，
          //    增量查询会**静默命中 0 条**（不报错，只是永远拉不到东西）。
          //    所以主查询必须传 **Date 对象**。
          //    历史数据里可能还有数字型 updatedAt（早期版本写的），故再补一支数字比较：
          //    两支各查各的类型桶（Date 与 Number 在云开发里是分开索引的），并集才是全集。
          //
          // 🚨 deletedAt **不再单独查**：它是数字 1（软删标记），不是时间戳，
          //    `_.gt(sinceEff)` 永不命中，写上去只是自欺欺人。
          //    删除的传播靠**删除动作同时 bump updatedAt**（deleteProduct 写 db.serverDate()）→ 删除商品会作为墓碑出现在增量里，前端据此剔除本地缓存。
          const sinceEff = Math.max(0, since - SYNC_SLACK);
          const ILIM = 100;
          const seen = {};
          let overflow = false;
          let rows = [];
          let band = null;
          let bandProvided = false;
          let bandErr = '';

          // 🚀 两路**并发**（v1.4.7）：① 变更商品（字段全、数量少）② 价档窄带（字段少、覆盖全表）。
          //    冷启动从「27 次调用 × 3086 款全量」压到「**1 次**调用」：
          //    两次数据库扫描并行跑，墙钟时间 ≈ max(两者) 而不是相加。
          const bandP = needBand ? fetchTierBand() : Promise.resolve(null);
          // 总数与 delta / 窄带**三路并发**：增量主路径的墙钟时间取决于最慢那一路，
          // 串行加一次 count 会白白多花一次往返（增量原本就只有 1 次调用）。
          const totalP = countTotal();
          const deltaP = (async function () {
            const qDate = db.collection('products').where({ updatedAt: _.gt(new Date(sinceEff)) });
            const qNum = db.collection('products').where({ updatedAt: _.gt(sinceEff) });
            for (let qi = 0; qi < 2 && !overflow; qi++) {
              const q = qi === 0 ? qDate : qNum;
              for (let skip = 0; skip <= MAX_SKIP; skip += ILIM) {
                const r = await q.orderBy('_id', 'asc').skip(skip).limit(ILIM).get();
                const d = (r && r.data) || [];
                for (let i = 0; i < d.length; i++) {
                  const p = d[i];
                  if (!p || !p._id || seen[p._id]) continue;   // 两支可能有交集，按 _id 去重
                  seen[p._id] = 1;
                  rows.push(p);
                }
                // 边取边判：省掉一次 count 全表扫。超过上限说明大批量变更，降级全量。
                if (rows.length > INCR_CAP) { overflow = true; break; }
                if (!r || d.length < ILIM) break;
              }
            }
            return rows;
          })();

          try { band = await bandP; bandProvided = true; } catch (e) {
            bandErr = String((e && e.message) || e);
          }
          rows = await deltaP;
          totalCount = await totalP;

          if (overflow) {
            return {
              forceFullSync: true, syncAt: Date.now(), list: [], dbReady: true, hasMore: false,
              band: [], bandProvided: false, tierNeeded: !!needBand,
              diag: { ms: Date.now() - t0, scanMs: 0, scanned: 0, err: '', usersErr: usersErr, visFilterDegraded: false, bandErr: bandErr }
            };
          }
          // 🚨 窄带没拿到 = 价档不可信（授权用户会只剩零售价，还会传导到购物车/报价单）。
          //    这种情况下**绝不能返回半份数据**：老实降级全量，前端会重新拉一次完整商品。
          if (needBand && !bandProvided) {
            return {
              forceFullSync: true, syncAt: Date.now(), list: [], dbReady: true, hasMore: false,
              band: [], bandProvided: false, tierNeeded: true,
              diag: { ms: Date.now() - t0, scanMs: 0, scanned: 0, err: '', usersErr: usersErr, visFilterDegraded: false, bandErr: bandErr }
            };
          }
          list = rows.map(function (p) { return buildItem(p, false); });
          hasMore = false;
          tierBand = band;
          console.log('[getProducts] 增量 since=' + since + ' 变更=' + list.length +
            ' 窄带=' + ((band && band.length) || 0) + ' 档位=' + (needBand ? '有' : '无'));
        } else {
        // 前端已改为「一次取全量、本地按分类过滤」，这里必须分批 skip 拉取：
      // 云数据库单次 get 有条数上限，不分批的话商品一多列表就会被截断。
      // ⚠️ 必须是 100：云函数端单次 get 的上限就是 100 条，此处填大于 100 不会多拿，
      //    反而会让下面的「取不满即结束」判断误判成已取完 —— 商品超过 100 款时会静默丢数据。
      const LIMIT = 100;
      // 🚨 大目录全量限流阈值（2026-10-23 线上实录 EXCEED_MAX_RESPONSE_SIZE）：
      //    商品 ~1900 款时全量一次下发超云函数响应 1MB 硬上限。
      //    v1.5.5：阈值 500 → 1000。依据是列表已经瘦身（不转 params、只留首图），
      //    实测瘦身包 3086 款 ≈ 1438KB ≈ 466B/款 → 1000 款约 466KB，离 1MB 有 50%+ 余量。
      //    抬高它的意义：前端续拉的**调用次数**是「只出来 500 款」的主要失败面，
      //    首屏多给 500 条，续拉就从 26 页降到 6 页。
      const FULL_CAP = 1000;
      // 单页模式：前端在主路径失败时改用分页重取（每页 ≤100 款）。
      // 它同时躲开两类线上故障：① 整体扫描逼近函数 3 秒超时；② 返回体超过小程序 1MB 上限。
      const paged = (event.skip != null || event.limit != null);
      const startSkip = paged ? Math.max(0, Number(event.skip) || 0) : 0;
      // v1.3.54：管理员可在用户端隐藏商品（products.visHidden=1）。
      // 🚨 管理员自己**不过滤** —— 隐藏后仍要能进管理页看到并恢复，
      //    否则「藏起来」就变成「连自己都找不回来」，出问题时无从查证。
      // 兜底见下方 safeQuery：过滤后一行都查不到时，去掉条件重试，绝不让商品整体消失。
      const hideHidden = !isAdmin;
      // 🚨🚨 **where 是「替换」语义，不是「合并」语义**（2026-10-27 实测 + SDK 源码双重确认）：
      //    wx-server-sdk 的 where() 会 new 一个只带本次条件的 Query，**前一个条件被整个丢弃**。
      //    底层：tcb-admin-node/@cloudbase/database/dist/commonjs/query.js:119
      //      `return new Query(this._db, this._coll, QuerySerializer.encode(query), ...)`
      //    实测：.where({visHidden:_.neq(1)}).where({deletedAt:_.exists(false)})
      //          → 只剩 {"deletedAt":{"$exists":false}}，**visHidden 被吃掉**。
      //    原来的链式写法 = 隐藏商品过滤失效（普通用户仍能看到藏起来的货）+
      //    分类过滤失效 + 详情页按 id 过滤失效（limit(1) 会取到错的商品）。
      //    ✅ 正解：把所有条件装进**一次** where，用 `_.and([...])` 组合（实测 $and 语义正确，
      //       且 $and 内部可以再嵌 $or —— 详情页的 id/_id 双匹配就是这么写的）。
      //    ✅ field() 相反：它保留 where 条件，只替换投影 —— 链式 field 才是真覆盖。
      const buildQuery = (withVisibility) => {
        const conds = [];
        // ⚠️ 必须同时匹配 id 与 _id：列表下发时用的是 `id: p.id || p._id`，
        // 老数据/部分导入数据只有文档 _id 而没有显式 id 字段，若这里只查 id，
        // 详情页拿到的 productId 就永远匹配不上 → 返回空列表 → 前端报「商品不存在」。
        if (productId) conds.push(_.or([{ id: productId }, { _id: productId }]));
        else if (categoryId) conds.push({ categoryId });
        // ⚠️ 用 neq(1) 而不是 where({visHidden: 0})：绝大多数商品从未被写过这个字段，
        //    等值查 0 会把它们**全部漏掉**，等于「一开隐藏功能商品就清空」。
        //    neq 能同时覆盖「字段不存在」和「字段为 0」两种历史数据。
        if (hideHidden && withVisibility) conds.push({ visHidden: _.neq(1) });
        // 🚨 软删除（deletedAt=1）永不在货架出现：与 visHidden 同样用 exists(false)，
        // 同时覆盖「字段不存在」与「字段为 0」两种历史数据（见 visHidden 注释）。
        conds.push({ deletedAt: _.exists(false) });
        const q = db.collection('products');
        return conds.length === 1 ? q.where(conds[0]) : q.where(_.and(conds));
      };
      const buildQuerySafe = buildQuery;

      if (paged) {
        // 🚨 翻页必须带稳定排序：没有 orderBy 时 skip 翻页可能重复或漏掉文档。
        // 第一页顺带回一个总数，让前端在「分页兜底」这条路上也有完整性标尺。
        if (startSkip === 0) totalCount = await countTotal();
        // 🚨 单页上限放宽到 500（v1.5.5）：前端续拉页从 100 提到 400。
        //    为什么：3086 款按 100/页 = 31 次云函数调用，每次都要「查 identity + 读库存快照 +
        //    分页查询」，并发 8 时极易撞限流 / 3 秒超时；**只要有一页彻底失败，续拉就停在那里**，
        //    用户永远只看到首屏那几百款（这正是「只能出来 500 款」的形态）。
        //    现在一次调用内部按 100 分片并发取：调用次数降到 1/4，失败面同步缩小，
        //    而数据库查询总数不变（只是从「多次调用各查一次」变成「一次调用查多次」）。
        const wantLimit = Math.min(500, Math.max(1, Number(event.limit) || LIMIT));
        if (wantLimit <= LIMIT) {
          const res = await buildQuery().orderBy('_id', 'asc').skip(startSkip).limit(wantLimit).get();
          rows = (res && res.data) || [];
        } else {
          const slices = Math.ceil(wantLimit / LIMIT);
          const tasks = [];
          for (let i = 0; i < slices; i++) {
            const lim = Math.min(LIMIT, wantLimit - i * LIMIT);
            tasks.push(buildQuery().orderBy('_id', 'asc').skip(startSkip + i * LIMIT).limit(lim).get());
          }
          const parts = await Promise.all(tasks);
          parts.forEach(function (r) { rows = rows.concat((r && r.data) || []); });
        }
        // 正好拿满一页 = 后面还有；不满 = 到末尾（也覆盖「越界传了超大 skip」的情况）
        hasMore = rows.length === wantLimit;
      } else {
        // 🚨 冷启动首屏就卡在这条链路上：原来是一次 100 条**串行**翻页，
        //    1900 款商品 = 19 次数据库往返排队（≈1.5~3 秒，贴着云函数 3 秒上限），
        //    用户感知就是「每次打开小程序要等很久」。改成「先 count 再分片并发」：
        //    6 片一批、批内并行，19 页压到 4 轮。
        let total = 0;
        try {
          const c = await buildQuery().count();
          total = Number(c && c.total) || 0;
        } catch (e) { total = 0; }
        // count 与 list 同口径（同一个 buildQuery），可直接当完整性标尺回传。
        totalCount = total;
        // 🚨 大目录限流的**提前止损**（v1.4.2，2026-10-23 线上实录）：
        //    上一版仍先扫完全部 ~19 页（≈1900 款）再在下面砍到 500 条 —— 扫描本身
        //    在冷启动时直接撞客户端 3 秒上限（FUNCTIONS_TIME_LIMIT_EXCEEDED），
        //    主路径照样失败，等于白改。带 supportHasMore 的全量模式只扫前
        //    FULL_CAP/LIMIT 页（500 条 = 5 页），够数即停，余量交给前端分页续拉。
        const capped = event.supportHasMore === true && !productId && !categoryId;
        // 🚨 详情模式（productId 命中）：buildQuery 已带 _.or({id}/{_id}) 过滤，结果恒为 1 条，
        //    绝不该进下面的 count+全表分页机械（那是给列表首屏用的）。直接单查绕开一切分页循环，
        //    详情页永远只做一次 DB 往返，贴着 3 秒预算毫无压力——这是用户最高频路径的根治点。
        if (productId) {
          const res = await buildQuery().limit(1).get();
          rows = (res && res.data) || [];
        } else if (total > 0) {
          let pages = Math.min(Math.ceil(total / LIMIT), Math.ceil(MAX_SKIP / LIMIT));
          if (capped) pages = Math.min(pages, Math.ceil(FULL_CAP / LIMIT));
          const CONC = 6;
          for (let start = 0; start < pages; start += CONC) {
            const tasks = [];
            for (let i = start; i < Math.min(start + CONC, pages); i++) {
              tasks.push(buildQuery().orderBy('_id', 'asc').skip(i * LIMIT).limit(LIMIT).get());
            }
            const parts = await Promise.all(tasks);
            parts.forEach((r) => { rows = rows.concat((r && r.data) || []); });
          }
        } else {
          // count 失败（老数据 / 权限）→ 退回串行：绝不因为「数不出来」把商品丢光
          for (let skip = 0; skip <= MAX_SKIP; skip += LIMIT) {
            const res = await buildQuery().orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
            rows = rows.concat(res.data);
            if (res.data.length < LIMIT) break;
            if (capped && rows.length >= FULL_CAP) break;   // count 失败也要止损，绝不多扫
          }
        }
        // 限流命中：还有余量没扫 → 置 hasMore 交给前端续拉。
        // （count 失败时 total=0，用「已扫满 500」近似判断——多续拉一轮空页无害，宁可多问一句。）
        if (capped && (total > FULL_CAP || (!total && rows.length >= FULL_CAP))) hasMore = true;
      }

      // 🚨🚨 可见性过滤的兜底：加了 visHidden 条件却一行都查不到时，
      //    去掉条件重跑一次。绝不把「过滤条件不生效」说成「库里没有商品」——
      //    那会让管理员以为商品全被删了，跑去重建数据，这是不可逆的误操作。
      //    典型触发场景：cloudbase 对 neq + or 组合的索引要求、或字段类型异常。
      //
      // 🚨🚨 判据必须是「**去掉过滤后本该有货**」，而不是「rows 为空」——
      //    分页翻到最后一页之后（skip 超出总数）rows 天然为空，这是**正常**的翻页结束，
      //    若拿它当降级信号就会凭空拉回 100 条，hasMore 变成 true，
      //    前端据此继续翻页 → **死循环拉到底**。
      //    正确做法：查一次不带过滤的 count，只有「本来有货、过滤后变零」才是真降级。
      //    ⚠️ 还必须排除「翻页越界」：paged 且 startSkip>0 时 rows 为空 = 正常翻到头，
      //       此时 count 必然 >0，若放进来会回拉 100 条 + hasMore=true ——
      //       前端续拉在「商品总数恰为 100 整倍数」时会无限循环拉重复数据
      //       （2026-10-23 harness 用 skip=300 当场抓到）。故兜底仅限全量模式与第一页。
      if (hideHidden && !rows.length && !productId && (!paged || startSkip === 0)) {
        try {
          const c = await buildQuerySafe(false).count();
          const wouldHave = Number(c && c.total) || 0;
          if (wouldHave > 0) {
            const res = await buildQuerySafe(false).orderBy('_id', 'asc').limit(LIMIT).get();
            rows = (res && res.data) || [];
            // 分页模式下只补当前页；hasMore 沿用分页语义，不因兜底而置 true
            hasMore = paged ? (rows.length === LIMIT) : false;
            visFilterDegraded = true;   // 随 diag 回传，让页面能提示「隐藏功能未生效」
          }
        } catch (e) { /* 兜底也失败：保持空列表，dbErr 会带出真实原因 */ }
      }

      // 🚨 返回体 1MB 硬上限（2026-10-23 线上实录 EXCEED_MAX_RESPONSE_SIZE）：
      //    限流已在上面扫描时「提前止损」实现（capped → 只扫前 5 页 + hasMore）。
      //    这里只留一道保险：万一 rows 仍超阈值（未来分支改动忘了 capped），砍掉即可，
      //    hasMore 的置位不在重复做——避免两处口径漂移。
      if (event.supportHasMore === true && !paged && !productId && !categoryId && rows.length > FULL_CAP) {
        rows = rows.slice(0, FULL_CAP);
      }

      // 🚨 列表模式 vs 详情模式：列表一次性下发全部商品，必须瘦身，否则返回体轻易超
      //    小程序 1MB 上限 → 触发前端 fetchPaged 兜底重取 → 更慢更卡。商品卡只消费
      //    images[0] / summary / 三档价；详细参数(params)仅详情页用，列表一律不下发；
      //    图片只留首图（详情页走 productId 单查返回完整图册）。
      //    瘦身逻辑统一收口到上方的 buildItem（增量与全量共用，保证主键一致）。
      const isDetail = !!productId;
      list = rows.map(function (p) { return buildItem(p, isDetail); });
      }   // end else（全量分支）
    } catch (e) {
      dbReady = false;
      dbErr = String((e && e.message) || e);
    }
    scanMs = Date.now() - scanT0;
  }

  // 型号归一化：与 erpApi buildStockMap 的键规则一致（空格/下划线→连字符、小写、去首尾连字符），
  // 否则库里 model 'RG S2910' 与快照键 'rg-s2910' 永远对不上。（normKey 已在上方定义）
  // 库存快照 stockMap 已在**上方**提前加载（增量分支的价档窄带要用），此处不再重复读。

  list = list.map((p) => {
    // 删除标记（deletedAt）不参与库存状态，直接透传
    if (p && p.deletedAt) return p;
    // v1.8.63：能看数字的人（超管/平台管理员）不挂 stockStatus（他们看数字库存），
    //   避免「有货/无货」小标与数字双显示；其他人一律挂 stockStatus（有货 in / 无货 out）。
    if (!stockMap || canSeeStockNum) return p;
    const rec = stockMap[normKey(p.model)];
    p.stockStatus = (rec && Number(rec.qty) > 0) ? 'in' : 'out';
    return p;
  });

  return {
    list: list,
    dbReady: dbReady,
    syncAt: Date.now(),   // 增量同步基线：前端记下，下次以 since=syncAt 拉 delta
    showStock: !!showStock,
    stockUpdatedAt: stockUpdatedAt,
    hasMore: hasMore,
    // 🚨 服务端商品总数（v1.5.4）：前端完整性标尺。
    //    0 = 未取到 / 本次是详情查询（前端据此**不做**校验，绝不能当成「库是空的」）。
    total: totalCount,
    // ── 价档窄带（v1.4.7）──：与 delta 同一次调用返回，避免第二次云函数调用。
    //   行格式：[主键, 成本价|null, 经销商价|null, 库存标识''|'in'|'out']
    //   前端**只在内存**里回填这些价档，落盘仍走 _slimProduct（只留零售价）——铁律不破。
    //   访客（无任何档位权限）needBand=false → tierBand 为空数组，服务端连全表都不扫。
    tierBand: tierBand || [],
    tierNeeded: !!needBand,
    // 诊断：页面直接把它摆出来。① ms 逼近超时线 ② err 非空=读库失败 ③ scanned=实际扫描条数
    diag: {
      ms: Date.now() - t0, scanMs: scanMs, scanned: list.length,
      err: dbErr, usersErr: usersErr, visFilterDegraded: visFilterDegraded
    }
  };
}

// 🚨 云函数**绝不允许异常裸抛**：裸抛时客户端只拿到一个 errCode，
//    页面上永远只有一句「云端调用失败」，超时 / 未部署 / 代码异常长得一模一样。
//    这里兜成正常返回体 + diag，把真实原因交给页面显示，一次就能定位。
exports.main = async (event) => {
  try {
    return await handle(event);
  } catch (e) {
    return {
      list: [], dbReady: false, showStock: false, stockUpdatedAt: 0, hasMore: false,
      diag: { ms: 0, scanMs: 0, scanned: 0, err: String((e && e.message) || e), usersErr: '' }
    };
  }
};
