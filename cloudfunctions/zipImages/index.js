// cloudfunctions/zipImages/index.js
// 管理员批量传产品图：从微信聊天选 .zip → 前端传到云存储 → 本函数接力处理：
//   ① 首次调用：下载并解压 zip、枚举图片文件、按文件名推导型号、建任务文档，立即返回 jobId（毫秒级）
//   ② 后续按 jobId 每步处理一小批：取图 → 上传到云存储 products/<型号>/ → 按型号匹配 products、追加 images（最多 9 张、去重）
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
    report: { matched: 0, unmatched: [], overCap: [], errors: [] },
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
function nameToCandidates(path) {
  const base = String(path || '').split('/').pop();      // 去路径
  const dot = base.lastIndexOf('.');
  const name = dot > 0 ? base.slice(0, dot) : base;       // 去扩展名
  const stripped = name.replace(/_\d+$/, '');             // 去末尾 _1/_2 序号
  const out = [];
  if (name) out.push(name);
  if (stripped && stripped !== name) out.push(stripped);
  return out.map((s) => s.trim()).filter(Boolean);
}
// 云存储路径里型号要安全：只留字母数字/中文/点/横杠
function safeModel(m) {
  return String(m || '').replace(/[^\w一-龥.\-]/g, '_').slice(0, 40) || 'unknown';
}

// 按候选名找商品；返回 { list, model } —— model 是**实际命中**的型号（去掉 _1/_2 序号后的真型号），
// 用于云存储目录命名，避免把图传到 products/ABC-200_1/ 这种带序号的错目录里。
async function matchProducts(candidate) {
  const c = String(candidate || '').trim();
  if (!c) return { list: [], model: '' };
  let res = await db.collection('products').where({ model: c }).limit(50).get();
  let list = (res && res.data) || [];
  if (list.length) return { list: list, model: c };
  const stripped = c.replace(/_\d+$/, '');
  if (stripped && stripped !== c) {
    res = await db.collection('products').where({ model: stripped }).limit(50).get();
    list = (res && res.data) || [];
    if (list.length) return { list: list, model: stripped };
  }
  return { list: [], model: c };
}

/* ---------------- 处理一批 ---------------- */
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

  const report = job.report || { matched: 0, unmatched: [], overCap: [], errors: [] };
  const errors = [];
  // 🚨 批内同商品累加器：同一批里多张图可能命中同一款商品，
  //    若每张都拿"批开始时查到的旧快照"做基准写回，后一张会覆盖前一张（实测丢图）。
  //    这里以商品 _id 记录本批最新 images，后续写入都基于它递增。
  const touched = {};

  for (let k = 0; k < matched.length; k++) {
    const m = matched[k];
    const item = m.item;
    if (!m.products.length) {
      if (report.unmatched.length < MAX_LIST && report.unmatched.indexOf(item.name) < 0) report.unmatched.push(item.name);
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
        const cur = (touched[prod._id] || (prod.images || []).filter(Boolean)).slice();
        if (cur.length >= MAX_IMAGES) {
          if (report.overCap.length < MAX_LIST && report.overCap.indexOf(prod.model) < 0) report.overCap.push(prod.model);
          continue;
        }
        if (cur.indexOf(fileID) >= 0) continue; // 去重
        const merged = cur.concat([fileID]).slice(-MAX_IMAGES);
        await db.collection('products').doc(prod._id).update({ data: { images: merged } });
        touched[prod._id] = merged;
        report.matched++;
      }
    } catch (e) {
      const msg = (e && e.message) || String(e);
      errors.push(item.name + '：' + msg);
      if (report.errors.length < 50) report.errors.push(item.name);
    }
  }

  const newDone = start + slice.length;
  const finished = newDone >= (job.total || 0);
  const patch = {
    done: newDone,
    report: report,
    progress: '已处理 ' + newDone + '/' + (job.total || 0),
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
    progress: patch.progress
  };
}

/* ---------------- 入口 ---------------- */
exports.main = async (event, context) => {
  const ev = event || {};
  try {
    // 诊断探针：本地/云端测试调用，验证服务端实际可运行时长（前端不调用）
    if (ev.action === 'ping') {
      const ms = Math.min(Math.max(Number(ev.ms) || 1000, 0), 60000);
      const t0 = Date.now();
      await new Promise(function (r) { setTimeout(r, ms); });
      return { success: true, pong: true, sleepMs: ms, elapsed: Date.now() - t0 };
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
