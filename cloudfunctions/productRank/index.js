// cloudfunctions/productRank/index.js
// 商品热度统计（v1.3.53）：支撑首页「常搜 / 常用」两种排序。
//
// ⚠️ 部署前提（2026-11-03 踩坑）：本函数依赖数据库集合 `productRank`，
//    但云开发**不会**因为代码里写了 db.collection('productRank') 就自动建集合。
//    若集合不存在：
//      · topBy 的 where().orderBy() 两次查询都拿不到集合 → 永远走内存兜底
//        （返回 indexed:false，首页「常搜/常用」排序失效，且界面上毫无提示）；
//      · report 的 update 失败后 fallback 到 set，两者在集合缺失时都抛错，
//        但外层仍 return { success: true } → 上报计数**静默丢失**，一条都不落库。
//    所以上线前必须在云开发控制台「数据库 → 新建集合 productRank（权限选无权限/ADMINONLY）」，
//    并给 search、used 两个字段各建一条「降序 / 非唯一」索引，等状态变「正常」后验证：
//    云端测试入参 {"action":"get"}，返回里 indexed 应为 true。
//
// 两个口径，含义完全不同，不要混：
//   search —— 常搜：这批商品**被搜到过**（用户输入关键字时，本地把命中的前 N 个 id 记一次）。
//             它只说明「被看见」，不代表用户想买。
//   used   —— 常用：这批商品**被加过购物车**（真实下单意向的最强信号）。
//
// 🔴 隐私铁律：只统计商品 id 与次数，**绝不记录 openid、昵称、手机号**，
//    也不记录用户搜了哪个词。search 计数的入参只有商品 id，搜索词本身不出小程序。
//    这既避免了在云端沉淀用户行为画像，也让本文件可以安心公开。
//
// 计数用 _.inc 累加，因此**天然幂等**：同一条上报重发两次只会多 2，不会覆盖成 1。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 单次上报最多 30 个 id：云函数实际 timeout 只有 3 秒，逐条 update 必须限量。
// 前端分片提交（见 services/rank.js）。
const MAX_REPORT = 30;
// 下发热度榜单的条数：排序只需要头部，长尾对排序没有贡献，全量下发反而撑爆返回体
const TOP_N = 120;
// 索引缺失时的兜底扫描上限（云函数内单次 get 上限 1000 条）
const FALLBACK_SCAN = 1000;
// 计数上限：防止脚本刷爆（单个商品一百万次毫无意义，且会让排序被单个 id 绑架）
const MAX_COUNT = 100000;

function sanitizeId(x) {
  return String((x == null ? '' : x)).trim().slice(0, 64);
}

// 🚨 管理员判定必须走统一口径（白名单 ∪ users 双主键并集）。
//    原先这里是内联单查 `where({_openid}).get().data[0]`，两个问题：
//    ① 只认 _openid → 早期只写业务字段 openid 的老档案管理员被判成访客；
//    ② 同一人两条档案时 data[0] 取到的可能是 visitor 那条。
//    本文件里这段代码曾经**重复定义了两次**（第二个覆盖第一个），一并收敛成一份。
const createGuard = require('./_guard');
const isAdminOpenid = createGuard(db, { allowCompanyAdmin: true });

// ── 全局排序口径（v1.3.55）──
// 用户端**不再提供排序入口**：排序是老板对货架的主观决定，不是每个用户的个人偏好。
// 口径存 config 集合单文档，所有人读同一份；只有管理员能写。
// 🚨 为什么塞在本文件而不是新建云函数：排序链路唯一已经在跑的就是本函数，
//    一次往返同时拿到「口径 + 热度榜」，省一次云往返（冷启动路径敏感）；
//    新建函数则多一个部署点、多一次失败可能。
const SORT_KEY = 'homeSort';
// 白名单：绝不接受前端任意字符串。非法值会静默排不出东西，必须在云端挡死。
const SORT_MODES = ['default', 'search', 'used', 'stock'];

function normSortBy(x) {
  const v = String((x == null ? '' : x)).trim();
  return SORT_MODES.indexOf(v) >= 0 ? v : 'default';
}

// 读全局排序口径。**绝不抛错**：取不到就回 default，
// 让首页退回置顶排序（= 现状），而不是白屏或卡住。
async function readSortBy() {
  try {
    const r = await db.collection('config').doc(SORT_KEY).get();
    const d = (r && r.data) || null;
    return d ? normSortBy(d.by) : 'default';
  } catch (e) {
    return 'default';
  }
}

exports.main = async (event) => {
  const ev = event || {};
  const action = ev.action || 'get';
  const col = db.collection('productRank');

  // ── 取某个口径的 TOP_N ──
  // 🚨 为什么要有兜底：`where({x:_.gt(0)}).orderBy('x')` **必须**有索引可用，
  //    否则微信云开发直接抛错。此前这里只有 catch→静默降级，于是「没建索引」=
  //    「常搜/常用两种排序永久失效」，而且界面上完全看不出来（只是排序不生效）。
  //    现在索引缺失时退化成「取一批回来内存排序」：不完整但远好于整个功能假死。
  //    有计数的商品数远小于商品总数（只统计被搜到 / 被加购过的），
  //    单次 get 上限 1000 条基本能覆盖全量。
  async function topBy(field) {
    try {
      const r = await col.where({ [field]: _.gt(0) }).orderBy(field, 'desc').limit(TOP_N).get();
      return { list: (r && r.data) || [], indexed: true };
    } catch (e) {
      const r2 = await col.where({ [field]: _.gt(0) }).limit(FALLBACK_SCAN).get();
      const arr = ((r2 && r2.data) || []).slice().sort(function (a, b) {
        return (Number(b && b[field]) || 0) - (Number(a && a[field]) || 0);
      });
      console.warn('[productRank] orderBy(' + field + ') 不可用（多半缺索引），已用内存排序兜底：' + (e && e.message));
      return { list: arr.slice(0, TOP_N), indexed: false };
    }
  }

  // ── 读取全局排序口径（所有账号可读）──
  if (action === 'sort') {
    return { success: true, by: await readSortBy() };
  }

  // ── 管理员：设置全局排序口径 ──
  if (action === 'setSort') {
    const { OPENID } = cloud.getWXContext();
    let admin = false;
    try { admin = await isAdminOpenid(OPENID); } catch (e) { admin = false; }
    if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
    // 🚨 白名单必须在**写之前**校验：不能先写进去再判断，
    //    否则一个拼错的值会静默落库，所有用户首页全部按无效口径排（= 全站货架乱掉）。
    const by = normSortBy(ev.by);
    if (by !== String(ev.by || '').trim()) {
      return { success: false, errMsg: '排序方式不合法，可选：' + SORT_MODES.join(' / ') };
    }
    await db.collection('config').doc(SORT_KEY).set({
      data: { by: by, byAdmin: OPENID, updatedAt: Date.now() }
    });
    // 🚨 回读校验：doc().set 静默失败的情况存在，写完必须确认落库值一致。
    const back = await readSortBy();
    if (back !== by) return { success: false, errMsg: '排序方式未能保存到云端，请重试' };
    return { success: true, by: back };
  }

  // ── 读取榜单：所有账号可读 ──
  if (action === 'get') {
    try {
      // 两次查询取并集：只查有计数的（count > 0），
      // 避免把「从未被搜过」的全部商品拖回来。
      const [hot, used] = await Promise.all([topBy('search'), topBy('used')]);
      const out = {};
      (hot.list || []).forEach(function (d) {
        if (!d || !d.pid) return;
        const k = sanitizeId(d.pid);
        out[k] = Object.assign({}, out[k], { search: Number(d.search) || 0 });
      });
      (used.list || []).forEach(function (d) {
        if (!d || !d.pid) return;
        const k = sanitizeId(d.pid);
        out[k] = Object.assign({}, out[k], { used: Number(d.used) || 0 });
      });
      return {
        success: true, list: out, count: Object.keys(out).length, by: await readSortBy(),
        // indexed=false 表示本次走的是内存排序兜底（缺索引）——前端不用管，管理员排查时用得上
        indexed: !!(hot.indexed && used.indexed)
      };
    } catch (e) {
      // 未建索引时 orderBy 会失败：这是纯辅助数据，取不到必须**安静降级**，
      // 绝不能让「热度排序不可用」升级成「首页打不开」。
      console.warn('[productRank] get failed:', e && e.message);
      // 注意：口径仍要返回 —— 管理员指定的排序方式是全局规则，
      // 不能因为热度榜挂了就连排序规则一起丢掉（那会让货架顺序随数据库故障乱跳）。
      return { success: false, errMsg: '热度读取失败', list: {}, by: await readSortBy(), degraded: true };
    }
  }

  // ── 上报计数 ──
  if (action === 'report') {
    const raw = Array.isArray(ev.items) ? ev.items : [];
    if (!raw.length) return { success: true, written: 0 };
    if (raw.length > MAX_REPORT) {
      return { success: false, errMsg: '单次最多 ' + MAX_REPORT + ' 个，请分片上报' };
    }
    // 同一 id 多次上报先合并（前端分片可能重复），再逐条 inc
    const want = {};
    raw.forEach(function (it) {
      const pid = sanitizeId(it && it.pid);
      if (!pid) return;
      const s = Math.max(0, Math.min(50, Math.round(Number(it.search) || 0)));
      const u = Math.max(0, Math.min(50, Math.round(Number(it.used) || 0)));
      if (!s && !u) return;
      const cur = want[pid] || { pid: pid, search: 0, used: 0 };
      cur.search += s;
      cur.used += u;
      want[pid] = cur;
    });
    const list = Object.keys(want).map(function (k) { return want[k]; });
    if (!list.length) return { success: true, written: 0 };

    let written = 0;
    for (const it of list) {
      const patch = { updatedAt: Date.now() };
      if (it.search > 0) patch.search = _.inc(it.search);
      if (it.used > 0) patch.used = _.inc(it.used);
      // 🚨 update 对不存在的文档**不抛错**、静默 updated:0（与 backfill 同根因），
      //    绝不能只靠 catch 兜 set —— 必须显式检查 updated===0 后主动建档。
      let ok = false;
      try {
        const r = await col.doc(it.pid).update({ data: patch });
        ok = !!(r && r.stats && Number(r.stats.updated) > 0);
      } catch (e) { ok = false; }
      if (!ok) {
        try {
          await col.doc(it.pid).set({
            data: {
              pid: it.pid,
              search: it.search > 0 ? it.search : 0,
              used: it.used > 0 ? it.used : 0,
              updatedAt: Date.now()
            }
          });
          ok = true;
        } catch (e2) {
          console.error('[productRank] set error:', it.pid, e2 && e2.message);
        }
      }
      if (ok) written++;
    }
    // 计数是「锦上添花」的辅助数据，写失败绝不影响主流程（不抛错、不弹窗）
    return { success: true, written: written };
  }

  // ── 管理员：清零某个商品的热度（发现统计口径有问题时可人工纠偏）──
  if (action === 'reset') {
    const { OPENID } = cloud.getWXContext();
    // 🚨 云端测试 / 云函数间调用时 WXContext.OPENID 为空，按项目约定回退到 event._callerOpenid
    //    （仅当 OPENID 为空才认，与 shipOrder/dbClean 一致）；最终身份仍由 _guard 校验真实管理员。
    const id = OPENID || ev._callerOpenid;
    let admin = false;
    try { admin = await isAdminOpenid(id); } catch (e) { admin = false; }
    if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
    const ids = (Array.isArray(ev.ids) ? ev.ids : [ev.id]).map(sanitizeId).filter(Boolean);
    if (!ids.length) return { success: false, errMsg: '缺少商品 id' };
    let n = 0;
    for (const pid of ids.slice(0, MAX_REPORT)) {
      try { await col.doc(pid).remove(); n++; } catch (e) { /* 不存在也算清干净了 */ }
    }
    return { success: true, removed: n };
  }

  // ── 诊断（仅管理员）：检查 orders 里商品 id 的真实字段，排查 backfill 写 0 ──
  if (action === 'diag') {
    const { OPENID } = cloud.getWXContext();
    const id = OPENID || ev._callerOpenid;
    let admin = false;
    try { admin = await isAdminOpenid(id); } catch (e) { admin = false; }
    if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
    const SAMPLE = 20;
    const r = await db.collection('orders').orderBy('_id', 'asc').limit(SAMPLE).get();
    const rows = (r && r.data) || [];
    const report = rows.map(function (o) {
      const items = (o && o.items) || [];
      const first = items[0] || null;
      return {
        _id: (o && o._id) ? String(o._id).slice(0, 8) : '',
        itemCount: items.length,
        firstItemKeys: first ? Object.keys(first).slice(0, 20) : [],
        productId: first ? (first.productId != null ? String(first.productId).slice(0, 12) : 'MISSING') : 'NO_ITEMS'
      };
    });
    const withItems = report.filter(function (x) { return x.itemCount > 0; }).length;
    const withPid = report.filter(function (x) { return x.productId !== 'MISSING' && x.productId !== 'NO_ITEMS'; }).length;
    return { success: true, scanned: rows.length, withItems: withItems, withProductId: withPid, report: report };
  }

  // ── 管理员：用历史订单回填「常用」计数（一次性纠偏，让排序立刻有数据）──
  // 产品里「常用」原本只统计「加购 / 开单」事件，历史订单从未计入；
  // 新装 / 刚修好上报链路的客户，productRank 是空的，"常用优先"排序看着像没生效。
  // 这条动作扫 orders 集合，按「商品出现在订单里的次数」累加到 used，让排序立刻反映真实成交。
  // 🚨 只累加、幂等靠 inc；整轮重跑会翻倍 —— 需要重算时先调 reset 清空对应商品再 backfill。
  // 🚨 云函数实际 timeout ≈ 3 秒，必须让「单次调用」稳稳跑完：
  //    · 读：游标续跑。传 sinceId（上一轮返回的 nextId，即本批最后一条订单 _id），
  //      用 where({_id:_.gt(sinceId)}).orderBy('_id','asc').limit(BATCH) 取下一窗口（对象写法，见 genThumbs 范式），
  //      不再用 skip 深翻页（skip 在服务端仍要扫前面所有行，深翻页会超时且可能漏单）。
  //    · 写：本批命中的商品并发写回（Promise.all），几百次 DB 往返并行化，整体 < 3 秒。
  //    每轮返回 nextId + done，带 nextId 接力跑到 done:true 即可。
  if (action === 'backfill') {
    const { OPENID } = cloud.getWXContext();
    // 🚨 云端测试 / 云函数间调用时 WXContext.OPENID 为空，按项目约定回退到 event._callerOpenid
    //    （仅当 OPENID 为空才认，与 shipOrder/dbClean 一致）；最终身份仍由 _guard 校验真实管理员。
    const id = OPENID || ev._callerOpenid;
    let admin = false;
    try { admin = await isAdminOpenid(id); } catch (e) { admin = false; }
    if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };

    const BATCH = 100;   // 每轮最多扫 100 单
    // 🚨 游标续跑：sinceId 为空 = 从头扫；非空 = 从「最后处理的订单 _id」之后继续，不重复、不漏。
    const sinceId = (typeof ev.sinceId === 'string' && ev.sinceId) ? ev.sinceId : '';
    let q = db.collection('orders').orderBy('_id', 'asc').limit(BATCH);
    // 🚨 必须用 _.gt 的对象写法，不能写字符串 '>' 简写——后者在本 SDK 会抛错（且原本在 try 外更致命）。
    if (sinceId) q = q.where({ _id: _.gt(sinceId) });   // _id 唯一且递增，严格大于即下一窗口
    const agg = {};
    let scanned = 0, lastId = '';
    try {
      const r = await q.get();
      const rows = (r && r.data) || [];
      rows.forEach(function (o) {
        const oid = o && o._id;
        if (oid) lastId = oid;          // 记录本批最后一条 _id，作为下一轮游标
        const items = (o && o.items) || [];
        const seen = {};
        items.forEach(function (it) {
          // 🚨 兼容历史订单多种商品 id 字段（productId / id / _id / pid），避免扫到订单却 pids:0
          const pid = sanitizeId(it && (it.productId || it.id || it._id || it.pid));
          if (!pid || seen[pid]) return;   // 同一单里同一商品只计一次
          seen[pid] = 1;
          agg[pid] = (agg[pid] || 0) + 1;
        });
      });
      scanned = rows.length;
    } catch (e) {
      console.error('[productRank] backfill 扫描异常：', e && e.message);
      return { success: false, errMsg: '扫描异常：' + (e && e.message) };
    }

    // 累加写回本批（inc 天然幂等；本批内同一商品已聚合，每商品仅 1 次写）。并发写，避免串行超时。
    // 🚨 根因修复（2026-11-04）：本 SDK 的 doc().update() 对**不存在的文档不抛错**，
    //    静默返回 stats.updated:0（源码 index.js:1519 `updated: updateResult.updated || 0`）。
    //    旧代码只在 catch 里兜 set → catch 永不触发 → 新 pid 的文档永远建不出来，
    //    backfill 扫完返回 success 但库里一条都没有（get 查回 count:0）。
    //    ⚠️ report 动作有同样的坑（新 pid 的 search 计数一直在静默丢失），一并修。
    const pids = Object.keys(agg);
    async function writePid(pid, n) {
      try {
        const r = await col.doc(pid).update({ data: { used: _.inc(n), updatedAt: Date.now() } });
        // updated===0 = 文档不存在（或没命中），必须主动 set 建档 —— 绝不能只靠 catch
        if (r && r.stats && Number(r.stats.updated) > 0) return 1;
      } catch (e) { /* 走 set 兜底 */ }
      try {
        await col.doc(pid).set({ data: { pid: pid, used: n, updatedAt: Date.now() } });
        return 1;
      } catch (e2) { return 0; }   // 单条失败不应中断整批
    }
    let written = 0;
    try {
      const res = await Promise.all(pids.map(function (pid) { return writePid(pid, agg[pid]); }));
      written = res.reduce(function (a, b) { return a + b; }, 0);
    } catch (e) {
      console.error('[productRank] backfill 写回异常：', e && e.message);
    }
    const done = scanned < BATCH;   // 本批没扫满 = 已到尾，无更多订单
    return {
      success: true,
      scanned: scanned,
      pids: pids.length,
      written: written,
      nextId: lastId,            // 下一轮接力传这个（从头则传空或不传）
      done: done,
      note: done ? '历史订单已回填完成' : '本批完成，请带 nextId 再跑一次接力'
    };
  }

  return { success: false, errMsg: '未知操作' };
};