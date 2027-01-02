// cloudfunctions/zipImages/index.js
// 管理员批量传产品图：从微信聊天选 .zip → 前端传到云存储 → 本函数接力处理：
//   ① 首次调用：下载并解压 zip、枚举图片文件、按文件名推导型号、建任务文档，立即返回 jobId（毫秒级）
//   ② 后续按 jobId 每步处理一小批：取图 → 上传到云存储 products/<型号>/ → 按型号匹配 products、**同型号直接替换旧图**（最多 9 张）
//   ③ 全程远小于 wx.cloud.callFunction 的 3 秒客户端硬上限（-504003），界面不会"点了没反应"
//
// 🚨 为什么必须接力：解压 + 给几十/几百款商品逐个传图，必然 >3 秒；同步直调必撞 -504003。
//    拆成"启动→每步处理一小批→查进度"后，每一步都是独立调用、都远小于 3 秒。
//
// 🚨 为什么 plan 里绝不能放图片二进制（历史事故）：
//    曾把 JSZip 的 entry 对象直接写进任务文档 —— entry 持有该图片的压缩二进制，
//    JSON 序列化后体积膨胀约 3.5 倍（实测：1.5MB 的 zip → plan 序列化 5.2MB）。
//    几十上百张图 → 文档几十 MB，撑爆云数据库单文档上限、并把"首次调用"拖过服务端超时被强杀，
//    前端拿不到 jobId 就无限重试，用户最终只看到「0 张 / 后台仍在同步」。
//    现在 plan 只存元数据（路径 / 文件名 / 扩展名 / 候选型号）；需要二进制时按 fileID 现解压（实例内缓存）。
const cloud = require('wx-server-sdk');
const JSZip = require('jszip');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
// 管理员判定：唯一口径见同目录 _guard.js（白名单 ∪ users 双主键取最高）
const isAdminOpenid = require('./_guard')(db);

const JOB_COLL = 'zipJobs';
const JOB_TTL = 30 * 60 * 1000;        // 30 分钟没进展就作废
const BATCH = 2;                        // 每步最多处理几张图（控制单步 < 3 秒；每步还要重新解压取图，留足余量）
const MAX_IMAGES = 9;                   // 单款商品最多 9 张图（与编辑页一致）
const MAX_LIST = 100;                   // 报告里 unmatched/overCap 列表上限，防文档膨胀
const IMG_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;

/* ---------------- zip 取用（实例级缓存，绝不入库） ---------------- */
// 🚨 云函数实例会被复用：同一 fileID 的 zip 只下载解压一次；
//    冷启动则重新下载（下载带重试，云存储事件抖动可自愈）。
let ZCACHE = { fileID: '', zip: null };

// 🚨 服务端 cloud.downloadFile() 与客户端 wx.cloud.downloadFile() 的返回**不是一回事**：
//    - 服务端（wx-server-sdk → @cloudbase/node-sdk）：**不传 `tempFilePath` 入参时返回 `{ fileContent: Buffer }`，
//      根本没有 `tempFilePath` 字段**（只有传了那个入参，SDK 才会把响应流写到该路径并置 fileContent=undefined）。
//      见 node_modules/@cloudbase/node-sdk/dist/storage/index.js：`fileContent: tempFilePath ? undefined : body`。
//    - 客户端 wx.cloud.downloadFile：才返回 `{ tempFilePath }`。
//    历史事故：这里曾读 `dl.tempFilePath` → 永远为空 → 每次都被判「下载失败」，还要白等 0.8s + 1.6s 退避，
//    叠加真实下载耗时必然超过云函数超时（线上 3 秒）→ 云端强杀 → 前端连续失败 → 只报「后台处理未能启动」。
async function downloadZipBuf(fileID) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const dl = await cloud.downloadFile({ fileID: fileID });
      const content = dl && dl.fileContent;
      if (content && content.length) {
        return Buffer.isBuffer(content) ? content : Buffer.from(content);
      }
      lastErr = new Error('云存储未返回文件内容');
    } catch (e) {
      lastErr = e;
    }
    // 重试不能拖太久：整个「启动」必须在云函数超时内跑完，退避久了等于自己把超时耗尽
    if (attempt < 1) await new Promise(function (r) { setTimeout(r, 400); });
  }
  throw new Error('压缩包下载失败：' + ((lastErr && lastErr.message) || '未知错误'));
}

async function getZip(fileID) {
  const fid = String(fileID || '');
  if (!fid) throw new Error('任务缺少压缩包标识，无法续跑');
  if (ZCACHE.fileID === fid && ZCACHE.zip) return ZCACHE.zip;
  const buf = await downloadZipBuf(fid);
  let zip = null;
  try { zip = await JSZip.loadAsync(buf); } catch (e) {
    throw new Error('不是合法的 zip 压缩包（或已损坏）：' + ((e && e.message) || String(e)));
  }
  ZCACHE = { fileID: fid, zip: zip };
  return zip;
}

/* ---------------- 任务文档 ---------------- */
let COLL_READY = false;
async function ensureColl() {
  // 实例级只做一次：createCollection 已存在会抛错，白跑一次 HTTP 往返也是超时预算的浪费
  if (COLL_READY) return;
  try { await db.createCollection(JOB_COLL); } catch (e) { /* 已存在 */ }
  COLL_READY = true;
}
async function putJob(job) {
  await ensureColl();
  const now = Date.now();
  const doc = {
    type: 'zipImages',
    fileID: job.fileID || '',
    plan: job.plan || [],
    total: job.total || 0,
    done: 0,
    status: 'running',
    progress: job.progress || '准备中…',
    report: { matched: 0, unmatched: [], overCap: [], errors: [], unmatchedDetail: {} },
    createdAt: now,
    updatedAt: now
  };
  try {
    await db.collection(JOB_COLL).doc(job.id).set({ data: doc });
  } catch (e) {
    throw new Error('任务创建失败：' + ((e && e.message) || String(e)));
  }
  return Object.assign({}, doc, { id: job.id });
}
async function getJob(id) {
  try {
    const r = await db.collection(JOB_COLL).doc(id).get();
    return (r && r.data) || null;
  } catch (e) { return null; }
}
async function stepJob(id, patch) {
  const cur = await getJob(id);
  if (!cur) return null;
  const next = Object.assign({}, cur, patch || {}, { updatedAt: Date.now() });
  delete next._id;
  try {
    await db.collection(JOB_COLL).doc(id).set({ data: next });
  } catch (e) {
    throw new Error('任务状态写入失败：' + ((e && e.message) || String(e)));
  }
  return next;
}

/* ---------------- 文件名 → 型号 ---------------- */
// 例：photo/SFP-1000_1.png → 候选 ["SFP-1000_1", "SFP-1000"]
// 🚨 图片命名脚本会把型号里的 '*' 安全化成 '_'（型号 18D-101(3.5*1.35) → 图 18D-101(3.5_1.35).png），
//    只去末尾序号仍匹配不上（2026-10-16 实测 8 款全落 unmatched）。这里对每个候选再补一个
//    把 '_' 换回 '*' 的变体，matchProducts 用精确查询逐个试即可命中这类"星号被写成下划线"的型号。
//    变体只是多一条查询：正常型号（不含 '*'）第一条就命中，绝不会误配到别的商品。
function nameToCandidates(path) {
  const base = String(path || '').split('/').pop();      // 去路径
  const dot = base.lastIndexOf('.');
  const name = dot > 0 ? base.slice(0, dot) : base;       // 去扩展名
  const stripped = name.replace(/_\d+$/, '');             // 去末尾 _1/_2 序号
  const cores = [];
  if (name) cores.push(name);
  if (stripped && stripped !== name) cores.push(stripped);
  // 🚨 反方向兜底：图片按 ERP 商品**全名**命名（"锐捷RCB-1100无线控制器.png"）而库里 model 是纯型号时，
  //    整串候选永远匹配不上。这里把长名里的「型号段」（字母数字开头、含横杠/点/下划线的连续段）
  //    也抽出来当候选，前级精确匹配即可命中。纯型号图片名抽取结果与原候选重复（seen 去重），无副作用。
  //    实心长度 <4 的段（如序号 "1"）不进候选，避免过短候选触发子串误配。
  const segs = String(name).match(/[A-Za-z0-9][A-Za-z0-9\-_.]*/g) || [];
  segs.forEach(function (s) {
    const t = s.replace(/[._]+$/, '');
    if (t && t.replace(/[^0-9a-zA-Z]/g, '').length >= 4) cores.push(t);
  });
  const out = [];
  const seen = {};
  cores.forEach((c) => {
    [c, String(c).replace(/_/g, '*')].forEach((v) => {    // 原样 + 星号变体
      v = String(v).trim();
      if (v && !seen[v]) { seen[v] = 1; out.push(v); }
    });
  });
  return out;
}
// 云存储路径里型号要安全：只留字母数字/中文/点/横杠
function safeModel(m) {
  return String(m || '').replace(/[^\w一-龥.\-]/g, '_').slice(0, 40) || 'unknown';
}

/* ---------------- 模糊匹配（精确匹配的兜底） ---------------- */
// 🚨 为什么需要兜底：where({model}) 是**大小写敏感的精确相等**，而商品管理页的手动搜索是
//    「忽略大小写的子串包含」——同一型号稍有形态差异（大小写 / 首尾空格 / 全半角），
//    手动搜得到、精确匹配却对不上，用户看到的就是「自动映射失败」（2026-10-16 用户反馈）。
//    且图片命名脚本会把型号里的 / \ : * ? " < > | 安全化成 '_'（型号 18D-101(3.5*1.35)
//    → 图 18D-101(3.5_1.35).png），精确匹配同样对不上。
// 兜底正则：忽略大小写 + 候选里的 '_'/'*' 匹配「安全化字符或空白」这一整类 + 全角半角等价 + 首尾容忍空白。
// 只在精确匹配未命中时触发；能命中的必然是「同一型号的不同写法」，不会配到别的商品。
function escRe(ch) {
  return String(ch).replace(/[.*+?^${}()|[\]\\\-]/g, '\\$&');
}
// 命名安全化字符类：_ * 空白 / \ : ? " < > | 全角空格（图片名里的 _ 多半是这些字符变来的）
const SEP_CLASS = '[_*\\s/\\\\:?"<>|\u3000]';
function fuzzyPattern(c) {
  const s = String(c || '').trim();
  const parts = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    const code = ch.charCodeAt(0);
    if (/\s/.test(ch)) continue;                       // 空白两边都当不存在（任意位置容忍）
    let piece;
    if (ch === '_' || ch === '*') {
      piece = SEP_CLASS;                               // 安全化产物：_ / * 与一整类字符等价
    } else if (code >= 0x21 && code <= 0x7e) {
      piece = '[' + escRe(ch) + escRe(String.fromCharCode(code + 0xfee0)) + ']';   // 半角 ↔ 全角
    } else if (code >= 0xff01 && code <= 0xff5e) {
      piece = '[' + escRe(ch) + escRe(String.fromCharCode(code - 0xfee0)) + ']';   // 全角 ↔ 半角
    } else {
      piece = escRe(ch);
    }
    parts.push(piece);
  }
  // 每段之间容忍空白：型号里空格的有无/位置差异不影响匹配
  return '^\\s*' + parts.join('\\s*') + '\\s*$';
}

// 按候选名找商品；返回 { list, model } —— model 是**实际命中**的型号（去掉 _1/_2 序号后的真型号），
// 用于云存储目录命名，避免把图传到 products/ABC-200_1/ 这种带序号的错目录里。
// 级联：① 精确 → ② 去末尾序号后精确 → ③ 模糊（去序号）→ ④ 模糊（原样）→ ⑤⑥ 子串容错。
// trace（可选）：诊断用数组，每级 push {step,cand,hit,ms,err} —— 与实际流程共用同一套逻辑，
//    保证「诊断看到的」就是「实际执行的」，不会出现诊断说能中、实际不中的割裂。
async function matchProducts(candidate, trace) {
  const c = String(candidate || '').trim();
  if (!c) return { list: [], model: '' };
  const T = Array.isArray(trace) ? trace : null;
  async function step(label, cand, fn) {
    const t0 = Date.now();
    let list = [];
    let err = '';
    try {
      const r = await fn();
      list = (r && r.data) || [];
    } catch (e) {
      err = (e && e.message) || String(e);
    }
    if (T) T.push({ step: label, cand: cand, hit: list.length ? 1 : 0, ms: Date.now() - t0, err: err });
    return list;
  }
  let list = await step('①精确', c, function () {
    return db.collection('products').where({ model: c }).limit(50).get();
  });
  if (list.length) return { list: list, model: c };
  const stripped = c.replace(/_\d+$/, '');
  if (stripped && stripped !== c) {
    list = await step('②精确去序号', stripped, function () {
      return db.collection('products').where({ model: stripped }).limit(50).get();
    });
    if (list.length) return { list: list, model: stripped };
  }
  // ③④ 模糊兜底（忽略大小写 / 安全化字符 / 全半角 / 首尾空白）
  const fuzzyOrder = [];
  if (stripped && stripped !== c) fuzzyOrder.push(stripped);
  fuzzyOrder.push(c);
  for (let i = 0; i < fuzzyOrder.length; i++) {
    const fc = fuzzyOrder[i];
    list = await step(i === 0 && stripped && stripped !== c ? '③模糊去序号' : '④模糊原样', fc, function () {
      return db.collection('products').where({ model: db.RegExp({ regex: fuzzyPattern(fc), options: 'i' }) }).limit(50).get();
    });
    if (list.length) return { list: list, model: (list[0] && list[0].model) || fc };
  }
  // ⑤⑥ 容错兜底：候选作为「子串」出现在 model 中（忽略大小写），补「型号是商品名一部分」这类形态差
  //    ——这正是商品管理页手动搜索（子串包含）能搜到、但精确/锚定匹配对不上的主因。
  //    🚨 典型场景：ERP 商品的 model 是「锐捷 RCB-1100 无线控制器」这种带品牌/描述的长名，而图片按纯型号
  //       「RCB-1100」命名 → 精确/锚定全不中，只能靠子串命中。2026-10-17 用户反馈"ERP商品只成功一个"
  //       就是旧代码的「候选占 model 长度 ≥70%」这道闸把这类长名全挡了（实测 RCB-1100 vs 长名比值仅 0.47）。
  //    🚨 防误配双闸（替代原长度比闸）：① 候选「实心长度」（去分隔符后）≥4 —— 挡 "RCB"→"RCB-1100" 这类过短候选；
  //       ② 候选前后必须是「边界」（空 / 非字母数字）—— 挡 "ABC-1"→"ABC-1234"、"LC-2250C"→"LC-2250CX" 这类续接误配。
  //    多个命中取 model 最短的（最贴近型号本身）。
  const containOrder = [];
  if (stripped && stripped !== c) containOrder.push(stripped);
  containOrder.push(c);
  for (let j = 0; j < containOrder.length; j++) {
    const cand2 = containOrder[j];
    if (cand2.length < 3) continue;
    if (String(cand2).replace(/[^0-9a-zA-Z\u4e00-\u9fff]/g, '').length < 4) continue;   // 闸①：实心长度≥4
    // 标签：只有一个候选（无序号可去）时统一记「⑤子串」，避免诊断里出现名不副实的「去序号」
    const lvName = containOrder.length === 1 ? '⑤子串' : (j === 0 ? '⑤子串去序号' : '⑥子串原样');
    const all = await step(lvName, cand2, function () {
      return db.collection('products').where({ model: db.RegExp({ regex: escRe(cand2), options: 'i' }) }).limit(50).get();
    });
    const hit = (all || []).filter(function (d) {
      const m = String((d && d.model) || '');
      if (!m) return false;
      const idx = m.toLowerCase().indexOf(cand2.toLowerCase());
      if (idx < 0) return false;
      const cont = /[0-9a-zA-Z]/;                                                // 闸②：仅字母数字算"续接"
      const before = idx > 0 ? m.charAt(idx - 1) : '';
      const after = idx + cand2.length < m.length ? m.charAt(idx + cand2.length) : '';
      if (before && cont.test(before)) return false;
      if (after && cont.test(after)) return false;
      return true;
    }).sort(function (a, b) { return String(a.model).length - String(b.model).length; });   // 最短优先
    if (hit.length) return { list: hit, model: (hit[0] && hit[0].model) || cand2 };
  }
  return { list: [], model: c };
}

// 诊断专用：库内有没有「包含」该候选的型号（最多 3 个）。
// 🚨 只写进报告提示用户，绝不用于挂图——子串命中可能是外形相近的不同商品，挂错比挂不上更糟。
async function probeNear(candidate) {
  const core = String(candidate || '').trim().replace(/_\d+$/, '');
  if (!core) return [];
  const pat = core.replace(/[\s\S]/g, function (ch) {
    if (ch === '_') return '.';
    return escRe(ch);
  });
  try {
    const res = await db.collection('products').where({ model: db.RegExp({ regex: pat, options: 'i' }) }).limit(3).get();
    return ((res && res.data) || []).map(function (d) { return d && d.model; }).filter(Boolean);
  } catch (e) { return []; }
}

/* ---------------- 处理一批 ---------------- */
/* ---------------- 云文件清理 ---------------- */
// 删掉已经被替换下来的旧图 / 旧缩略图，不让它们白占云存储配额。
// 🚨 只删 cloud:// fileID；http 外链不是我们的文件，既删不掉也不该动。
// 🚨 一律吞异常：清理失败不能把「图已经写进去了」这件事变成一次报错。
// 🚨 deleteFile 单次上限 50，分片调用。
async function purgeFiles(list) {
  const files = Array.from(new Set((list || []).filter(function (f) {
    return typeof f === 'string' && f.indexOf('cloud://') === 0;
  })));
  if (!files.length) return 0;
  let n = 0;
  for (let i = 0; i < files.length; i += 50) {
    try {
      const r = await cloud.deleteFile({ fileList: files.slice(i, i + 50) });
      n += ((r && r.fileList) || []).filter(function (x) { return x && x.status === 0; }).length;
    } catch (e) { /* 删不掉就留着 */ }
  }
  return n;
}

async function processBatch(id, job) {
  const plan = job.plan || [];
  const start = job.done || 0;
  const slice = plan.slice(start, start + BATCH);
  if (!slice.length) {
    // 没有可处理的：直接标记完成
    await stepJob(id, { status: 'done', progress: '完成', done: job.total || 0 });
    return { success: true, finished: true, done: job.total || 0, total: job.total || 0, report: job.report || {}, matched: (job.report || {}).matched || 0 };
  }

  // 取 zip（实例内缓存命中即零成本；冷启动则重新下载解压）
  const zip = await getZip(job.fileID);

  // 报告对象提前建好：匹配阶段就要往里写诊断信息
  const report = job.report || { matched: 0, unmatched: [], overCap: [], errors: [] };
  if (!report.unmatchedDetail) report.unmatchedDetail = {};
  // 库内商品型号总数（一次性，写进报告供排查：图片多、库里型号少 = 商品导入没跑完，
  // 匹配不上不是格式问题而是货根本不在库里）
  if (report.dbTotal == null) {
    try {
      const cnt = await db.collection('products').count();
      report.dbTotal = (cnt && cnt.total) || 0;
    } catch (e) { report.dbTotal = 0; }
  }

  // 先串行查出每个候选匹配的 product（避免上传后才发现匹配不上，浪费云存储）
  // 🚨 串行而非裸 Promise.all：任一查询失败不影响整批，逐个容错。
  const matched = [];
  for (let i = 0; i < slice.length; i++) {
    const item = slice[i];
    const cands = item.candidates || [];
    let hit = null;
    try {
      for (let k = 0; k < cands.length; k++) {
        const r = await matchProducts(cands[k]);
        if (r.list.length) { hit = { item: item, model: r.model, products: r.list }; break; }
      }
    } catch (e) {
      hit = { item: item, model: cands[0] || '', products: [], matchErr: (e && e.message) || String(e) };
    }
    if (!hit) hit = { item: item, model: cands[0] || '', products: [] };
    matched.push(hit);
  }

  const errors = [];
  // 🚨 批内同商品累加器：同一批里多张图可能命中同一款商品，
  //    若每张都拿"批开始时查到的旧快照"做基准写回，后一张会覆盖前一张（实测丢图）。
  //    这里以商品 _id 记录本批最新 images，后续写入都基于它递增。
  const touched = {};
  // 同型号覆盖：本次任务里已经重置过的商品（跨批次持久化在 job.replaced 里）。
  // 🚨 键用商品 _id 而不是型号：同一型号若存在重复商品文档，按型号记只会重置第一条。
  const replacedSet = {};
  (job.replaced || []).forEach(function (m) { if (m) replacedSet[m] = true; });
  const nextReplaced = (job.replaced || []).slice();
  // 被替换下来的旧图 / 旧缩略图，批量末尾统一删云文件（逐张删会撞 3 秒上限）
  const toPurge = [];

  for (let k = 0; k < matched.length; k++) {
    const m = matched[k];
    const item = m.item;
    if (!m.products.length) {
      if (report.unmatched.length < MAX_LIST && report.unmatched.indexOf(item.name) < 0) {
        report.unmatched.push(item.name);
        // 诊断：库内有没有近似型号——区分「形态对不上」和「库里根本没有这个型号」。
        // 有近似 → 提示具体型号（把两边摆在一起，差在哪一眼可见）；没有 → 提示去补导商品。
        if (!report.unmatchedDetail[item.name]) {
          const near = await probeNear((item.candidates && item.candidates[0]) || item.name);
          report.unmatchedDetail[item.name] = near.length
            ? ('库内近似型号：' + near.join('、'))
            : '库内无近似型号（该型号可能未导入商品，请先在商品管理里导入）';
        }
      }
      continue;
    }
    try {
      const f = zip.files[item.path] || zip.file(item.path);
      if (!f) throw new Error('压缩包内已找不到该条目');
      const data = await f.async('nodebuffer');
      const seq = String(start + k + 1);
      const cloudPath = 'products/' + safeModel(m.model) + '/' + Date.now() + '_' + seq + '.' + (item.ext || 'jpg');
      const up = await cloud.uploadFile({ cloudPath: cloudPath, fileContent: data });
      const fileID = (up && up.fileID) || '';
      if (!fileID) throw new Error('云存储返回空 fileID');
      for (let p = 0; p < m.products.length; p++) {
        const prod = m.products[p];
        // 🚨 同名（同型号）= 替换，不是追加：本次任务里第一次给这个型号写图时基线清空，
        //    旧图册整册换掉。一个型号常有多张图（型号_1/_2/_3）且分落在不同批次，
        //    所以「是否已重置」必须记在任务文档（job.replaced）——只靠本批 touched 的话，
        //    第 2 张图会拿空基线重建，把第 1 张冲掉。
        const already = replacedSet[prod._id] === true;
        const base = already ? (prod.images || []).filter(Boolean) : [];
        const cur = (touched[prod._id] || base).slice();
        if (cur.indexOf(fileID) >= 0) continue; // 同型号里重复的图（zip 内重名）
        if (cur.length >= MAX_IMAGES) {
          if (report.overCap.length < MAX_LIST && report.overCap.indexOf(prod.model) < 0) report.overCap.push(prod.model);
          continue;
        }
        const merged = cur.concat([fileID]);
        // 本次被换下来的旧图 + 旧缩略图：从云存储真删，别让「换一次图留一份孤儿」慢慢吃满配额。
        // 只在首次重置时收集（already 时 prod.images 已经是本次写入的新图，没什么可删）。
        if (!already) {
          (prod.images || []).forEach(function (f) { if (f && merged.indexOf(f) < 0) toPurge.push(f); });
          if (prod.thumb) toPurge.push(prod.thumb);
        }
        // 🚨 v1.4.7：图片变更必须 bump updatedAt —— 增量同步靠 updatedAt 判断「这件商品改过」，
        //    不 bump 的话传了图的用户看到的仍是旧图册（客户端永远收不到这条变更）。
        // 🚨 同时把 thumb 清空：卡片取 `thumb || images[0]`，旧 thumb 还在就会一直显示
        //    被替换掉的那张旧图（这正是「传了图但看着没变」的真实原因）。
        //    清空后立刻回落 images[0]（新封面）；300px 缩略图由 genThumbs 接力回填。
        const upRes = await db.collection('products').doc(prod._id)
          .update({ data: { images: merged, thumb: '', thumbNoImg: false, updatedAt: db.serverDate() } });
        const upN = upRes && upRes.stats ? upRes.stats.updated : 0;
        if (!upN) {
          // 🚨 update 静默 0 行兜底（项目铁律）：set 是整文档替换，必须带上完整字段，否则会把商品其它字段抹掉
          const full = Object.assign({}, prod);
          delete full._id;
          full.images = merged;
          full.thumb = '';
          full.thumbNoImg = false;
          full.updatedAt = db.serverDate();
          await db.collection('products').doc(prod._id).set({ data: full });
        }
        touched[prod._id] = merged;
        if (!already) {
          replacedSet[prod._id] = true;
          nextReplaced.push(prod._id);
          report.replaced = (report.replaced || 0) + 1;
        }
        report.matched++;
      }
    } catch (e) {
      const msg = (e && e.message) || String(e);
      errors.push(item.name + '：' + msg);
      if (report.errors.length < 50) report.errors.push(item.name);
    }
  }

  // 统一清理本批被替换下来的旧图（删不掉不影响「图已写入」这个结果）
  const purged = await purgeFiles(toPurge);

  const newDone = start + slice.length;
  const finished = newDone >= (job.total || 0);
  const patch = {
    done: newDone,
    report: report,
    progress: '已处理 ' + newDone + '/' + (job.total || 0),
    // 已重置过的型号：跨批次持久化，保证同一型号的 2..9 张图追加到本次结果上，而不是各自重建
    replaced: nextReplaced,
    status: finished ? 'done' : 'running'
  };
  await stepJob(id, patch);
  return {
    success: true,
    finished: finished,
    done: newDone,
    total: job.total || 0,
    report: report,
    matched: report.matched,
    purged: purged,          // 本次真正从云存储删掉的旧文件数（诊断用）
    progress: patch.progress
  };
}

/* ---------------- 入口 ---------------- */
exports.main = async (event, context) => {
  const ev = event || {};
  // 🚨 2026-11-03 安全修复（审计第 1 条）：本函数原来**完全不校验调用者**。
  //    它会解压 zip、往 products.images 里批量追加图片，等于把「谁都能改商品图」敞开；
  //    更糟的是 ping（可睡 60 秒）与 diag（吐出库内型号样本）也对外开放 ——
  //    一个登录用户就能拿它当免费的长时间云函数用，并顺走商品库结构。
  //    管理员判定放在最前面：判定一次即可覆盖下面所有分支，不存在「某个动作忘了挡」。
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  if (!(await isAdminOpenid(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };
  try {
    // 诊断探针：本地/云端测试调用，验证服务端实际可运行时长（前端不调用）
    if (ev.action === 'ping') {
      const ms = Math.min(Math.max(Number(ev.ms) || 1000, 0), 60000);
      const t0 = Date.now();
      await new Promise(function (r) { setTimeout(r, ms); });
      return { success: true, pong: true, sleepMs: ms, elapsed: Date.now() - t0 };
    }

    // 🩺 匹配诊断（前端「批量传图」页的「匹配诊断」面板调用）：
    //    一次拿到三样事实 —— ① 库内商品型号总数；② 库内型号样本原文（看真实存储形态）；
    //    ③ 对指定图片名跑与实际流程**同一套** matchProducts，逐级记录 hit/耗时/报错。
    //    专门定位「手动搜得到、自动配不上」和「图片多、库里没货」两类问题。
    if (ev.action === 'diag') {
      const out = { dbTotal: 0, sample: [], diag: [], elapsed: 0 };
      const t0 = Date.now();
      try { out.dbTotal = (await db.collection('products').count()).total || 0; } catch (e) { out.countErr = (e && e.message) || String(e); }
      // 型号样本：分页拉（单次 get 上限 100 是项目铁律），只取 model 字段，最多 300 条
      const sample = [];
      for (let page = 0; page < 3 && sample.length < 300; page++) {
        try {
          const r = await db.collection('products').field({ model: true }).skip(page * 100).limit(100).get();
          const arr = (r && r.data) || [];
          if (!arr.length) break;
          arr.forEach(function (d) { if (d && d.model) sample.push(d.model); });
          if (arr.length < 100) break;
        } catch (e) { out.sampleErr = (e && e.message) || String(e); break; }
      }
      out.sample = sample;
      // 逐级匹配 trace：最多 5 个名字，总预算 20 秒（超预算就带着已收集的结果返回）
      const names = (Array.isArray(ev.imgNames) ? ev.imgNames : []).filter(Boolean).slice(0, 5);
      for (let i = 0; i < names.length; i++) {
        if (Date.now() - t0 > 20000) { out.budgetStop = true; break; }
        const name = String(names[i]);
        const cands = nameToCandidates(name);
        const trace = [];
        let finalHit = null;
        for (let k = 0; k < cands.length; k++) {
          const r = await matchProducts(cands[k], trace);
          if (r.list.length) { finalHit = { model: r.model, count: r.list.length }; break; }
        }
        out.diag.push({ name: name, candidates: cands, steps: trace, hit: finalHit });
      }
      out.elapsed = Date.now() - t0;
      return out;
    }

    // 首次调用：带 fileID，下载+解压+枚举
    if (ev.fileID && !ev.jobId) {
      // 🚨 走 getZip 而不是直接 downloadZipBuf：它带实例级缓存。
      //    「启动」被超时掐断是常态（下载+解压可能 >3 秒），前端会带同一个 fileID 重试；
      //    只要解压完成过一次（ZCACHE 已写入），重试就只剩"枚举 + 建任务文档"，
      //    几十毫秒即可返回，从而把 #jobId 交到前端手里、把接力真正启动起来。
      let zip = null;
      try {
        zip = await getZip(ev.fileID);
      } catch (e) {
        return { success: false, errMsg: (e && e.message) || '压缩包下载失败' };
      }
      // 🚨 plan 只存元数据，绝不存 entry（entry 含二进制，入库会撑爆文档并把首调拖超时）
      const plan = [];
      const seen = {};
      Object.keys(zip.files).forEach((path) => {
        const f = zip.files[path];
        if (f.dir) return;
        if (!IMG_RE.test(path)) return;       // 只收图片
        const dot = path.lastIndexOf('.');
        const ext = dot > 0 ? path.slice(dot + 1).toLowerCase() : 'jpg';
        const candidates = nameToCandidates(path);
        if (!candidates.length) return;
        if (seen[path]) return;
        seen[path] = true;
        plan.push({ path: path, name: String(path.split('/').pop()), ext: ext, candidates: candidates });
      });
      const jobId = 'zip_' + Date.now();
      if (!plan.length) {
        // 没有图片：建一个已完成任务，报告里说明
        await putJob({ id: jobId, fileID: ev.fileID, plan: [], total: 0, progress: '完成' });
        await stepJob(jobId, { status: 'done', report: { matched: 0, unmatched: [], overCap: [], errors: [], note: '压缩包里没有图片文件（支持 jpg/png/webp/gif/bmp）' } });
        // 顺手删掉临时压缩包
        try { await cloud.deleteFile({ fileList: [ev.fileID] }); } catch (e) {}
        return { success: true, jobId: jobId, total: 0, finished: true, matched: 0, report: { matched: 0, unmatched: [], overCap: [], errors: [], note: '压缩包里没有图片文件（支持 jpg/png/webp/gif/bmp）' } };
      }
      await putJob({ id: jobId, fileID: ev.fileID, plan: plan, total: plan.length, progress: '准备中…' });
      return { success: true, jobId: jobId, total: plan.length };
    }

    // 续跑：带 jobId
    if (ev.jobId) {
      const job = await getJob(ev.jobId);
      if (!job) return { success: true, missing: true, state: 'missing' };
      if (job.status === 'done') {
        return { success: true, finished: true, done: job.done || 0, total: job.total || 0, report: job.report || {}, matched: (job.report || {}).matched || 0, progress: job.progress || '' };
      }
      const out = await processBatch(ev.jobId, job);
      // 全部处理完 → 删掉临时压缩包，省云存储
      if (out.finished && job.fileID) {
        try { await cloud.deleteFile({ fileList: [job.fileID] }); } catch (e) {}
        ZCACHE = { fileID: '', zip: null };
      }
      return out;
    }

    return { success: false, errMsg: '缺少 fileID 或 jobId' };
  } catch (e) {
    // 🚨 任何未捕获异常都只回一句人话 + 标记 failed，绝不把堆栈/原始报错透传给界面
    const msg = (e && e.message) || String(e);
    if (ev.jobId) {
      try { await stepJob(ev.jobId, { status: 'failed', result: { errMsg: msg } }); } catch (e2) {}
    }
    return { success: false, errMsg: '处理失败：' + msg };
  }
};
