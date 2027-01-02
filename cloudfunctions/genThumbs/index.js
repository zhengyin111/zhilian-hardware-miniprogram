// cloudfunctions/genThumbs/index.js
// 批量回填商品缩略图。问题背景：导入商品时同步生成缩略图必撞云函数 3s 超时，
// 故 importProducts 把 thumb 留空，由本函数**接力**回填——可续跑、限时批处理。
//
// 单次调用：只处理「截至时间预算（~2.5s）或上限条数」内的商品，返回剩余数与游标，
// 前端循环调用直到 finished。已能拿到缩略图的（或首图是外部 URL 的）标记为非空，
// 不再被扫到，保证可续跑、不重复、不漏。
//
// 缩略图生成复用 saveProduct 的同款逻辑：取原图临时 URL → 拼 imageView2 实时转图 →
// 拉字节 → 以永久云文件回存（products.thumb 存 fileID）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const https = require('https');

function httpsGetBuffer(urlStr) {
  return new Promise((resolve, reject) => {
    const req = https.get(urlStr, { timeout: 8000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpsGetBuffer(res.headers.location));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('转图拉取失败 ' + res.statusCode)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('转图拉取超时')));
    req.on('error', reject);
  });
}

async function genThumb(fileID) {
  const tmp = await cloud.getTempFileURL({ fileList: [fileID] });
  const info = (tmp.fileList && tmp.fileList[0]) || {};
  const url = info.tempFileURL || info.download_url || '';
  if (!url) return '';
  const sep = url.indexOf('?') >= 0 ? '&' : '?';
  const thumbUrl = url + sep + 'imageView2/2/w/300/format/webp';
  const buf = await httpsGetBuffer(thumbUrl);
  if (!buf || !buf.length) return '';
  const cloudPath = 'products/thumbs/' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '.webp';
  const up = await cloud.uploadFile({ cloudPath: cloudPath, fileContent: buf });
  return up.fileID || '';
}

// 待处理判定：thumb 为空字符串或字段不存在，且不是「已确认无图」的商品
// 🚨 无图商品的 thumb 只能写空串，若不加 thumbNoImg 标记，它永远命中「thumb 为空」，
//    造成 remaining 永远不为 0、前端循环空转卡死后半截商品永远轮不到（实测只补了 260/1791）。
function pendingWhere() {
  return _.and([
    _.or([{ thumb: _.eq('') }, { thumb: _.exists(false) }]),
    _.or([{ thumbNoImg: _.exists(false) }, { thumbNoImg: _.eq(false) }])
  ]);
}


// v1.8.64：双主键并集取用户档案（_openid ∪ openid）——老档案可能只有业务字段 openid
async function findUserDocs(openid) {
  if (!openid) return [];
  try {
    const [r1, r2] = await Promise.all([
      db.collection('users').where({ _openid: openid }).get(),
      db.collection('users').where({ openid: openid }).get()
    ]);
    const seen = {}; const out = [];
    (r1.data || []).concat(r2.data || []).forEach(function (d) {
      if (!d) return;
      const k = d._id || ((d._openid || d.openid || '') + '|' + (d.role || ''));
      if (k && seen[k]) return;
      if (k) seen[k] = 1;
      out.push(d);
    });
    return out;
  } catch (e) { return []; }
}

exports.main = async (event) => {
  try {
    const { OPENID } = cloud.getWXContext();
    const docs = await findUserDocs(OPENID);
    if (!docs.some(function (u) { return u && u.role === 'admin'; })) return { success: false, errMsg: '无权限：仅管理员可生成缩略图' };

    const ev = event || {};
    const BUDGET_MS = 2500;          // 单次时间预算，留余量不撞 3s
    const MAX = Number(ev.limit) || 60; // 单次硬上限（兜底，实际由预算先断）
    const CONCUR = 3;               // 并发生成数：3 路并行约 2.5s 内可处理 ~15 张
    const t0 = Date.now();
    const col = db.collection('products');
    const base = pendingWhere();

    // 剩余待处理总数（用于进度展示）。不算精确实时也没关系，前端以 finished 为准。
    let remaining = 0;
    try { remaining = (await col.where(base).count()).total; } catch (e) {}

    let cursor = ev.cursor || '';
    let processed = 0, done = 0, failed = 0;

    // 单批拉取（带游标续跑，避免深翻页丢数据），再并发处理
    let w = base;
    if (cursor) w = _.and([base, { _id: _.gt(cursor) }]);
    const r = await col.where(w).orderBy('_id', 'asc').limit(MAX).get();
    const rows = (r.data || []);
    if (!rows.length) {
      return { success: true, processed: 0, done: 0, failed: 0, remaining: 0, finished: true, cursor: '' };
    }

    let idx = 0;
    let lastId = cursor;
    let skipped = 0;
    async function worker() {
      while (idx < rows.length && (Date.now() - t0) < BUDGET_MS) {
        const i = idx++;
        const p = rows[i];
        const firstImg = (p.images && p.images[0]) || '';
        let thumbVal = '';
        let ok = false;
        const noImg = !firstImg;
        if (firstImg.indexOf('cloud://') === 0) {
          try { thumbVal = await genThumb(firstImg); ok = !!thumbVal; } catch (e) { ok = false; }
        } else if (!noImg) {
          // 首图是外部 URL：直接复用首图标记为非空，避免反复重扫
          thumbVal = firstImg; ok = true;
        } else {
          // 无图商品：thumb 保持空，但打上 thumbNoImg 标记移出待处理集合
          ok = true;
        }
        try {
          const upd = { thumb: thumbVal || '', updatedAt: db.serverDate() };
          if (noImg) upd.thumbNoImg = true;
          await col.doc(p._id).update({ data: upd });
        } catch (e) { ok = false; }
        processed++;
        if (noImg && ok) skipped++;
        else if (ok && thumbVal) done++; else failed++;
        if (String(p._id) > String(lastId)) lastId = p._id;
      }
    }
    const workers = [];
    for (let k = 0; k < CONCUR; k++) workers.push(worker());
    await Promise.all(workers);

    // 刷新剩余数
    let left = 0;
    try { left = (await col.where(base).count()).total; } catch (e) {}
    return {
      success: true, processed: processed, done: done, failed: failed, skipped: skipped,
      remaining: left, finished: left === 0, cursor: lastId
    };
  } catch (e) {
    return { success: false, errMsg: '生成缩略图失败：' + (e.message || e) };
  }
};
