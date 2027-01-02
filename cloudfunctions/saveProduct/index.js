// cloudfunctions/saveProduct/index.js
// 管理员单品全量保存（新增 / 更新合一）：放开 model/summary/params/brand 之外，
// 也允许维护 price 三档、库存、图片、摘要——商品管理页是管理员维护商品的主入口，
// 与「下单详情里改价」是两回事（后者走订单折扣，不碰商品底价）。
// 白名单 + 数值清洗，杜绝任意字段写入；未带 id 时按 categoryId+model upsert，避免重复建档。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const https = require('https');

function toNum(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
}

// 价格/库存专用：区分「没填」与「填了 0」。
// 🚨 2026-11-03（审计 P0-7）：原来 toNum 把空串当 0 —— `Number('') === 0`。
//    商品编辑页/导入只填了零售价、成本价留空时，保存会把成本价从 1280 改成 0；
//    再叠加 createOrder 的取价逻辑，就是一张 0 元订单（不可逆的资损）。
//    这里返回 null 表示「这一档没填」，由调用方决定「沿用旧值」而不是写 0。
function numOrNull(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

// 取价：没填 → 沿用库里旧值（新增时没有旧值则 0）；填了（含显式 0）→ 用填的
function pickPrice(v, old) {
  const n = numOrNull(v);
  if (n !== null) return n;
  const o = numOrNull(old);
  return o === null ? 0 : o;
}

function cleanParams(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x) => x && (x.label || x.value))
    .map((x) => ({ label: String(x.label || '').trim().slice(0, 30), value: String(x.value != null ? x.value : '').trim().slice(0, 60) }))
    .slice(0, 30);
}

function cleanImages(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x) => typeof x === 'string' && x)
    .map((x) => String(x).slice(0, 200))
    .slice(0, 9);
}

// 拉取一个 HTTPS URL 的字节（标准 Node，不依赖 SDK 对 URL 的处理差异）。
// 云存储临时 URL 可能带 301 重定向，跟随一层保险。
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

// 为原图（cloud:// fileID）生成一张 300px WebP 缩略图：
//   ① 取带签名的临时下载地址；② 拼 imageView2 实时转图参数；③ 拉字节；
//   ④ 以永久云文件回存，products.thumb 存这个 fileID —— 卡片直接当普通云文件加载，可靠且不依赖临时 URL 有效期。
// 单品保存内联生成（~0.4s），批量导入因会撞 3s 超时改走 genThumbs 接力。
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

// 删除已经不再被任何商品引用的云文件（被删掉的旧图 + 旧缩略图）。
// 🚨 只删 cloud:// 的 fileID：http 外链是别人家的图，既删不掉也不该动。
// 🚨 一律吞异常：清理是「顺带做的事」，绝不能让它把一次成功的保存变成报错。
// 🚨 单次 deleteFile 上限 50 个，分片调用（本函数最多 9 张图 + 1 张缩略图，分片只是防御）。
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
    } catch (e) { /* 删不掉就留着，不影响主流程 */ }
  }
  return n;
}

function buildDoc(p, existing) {
  const categoryId = String(p.categoryId || '').trim();
  const model = String(p.model || '').trim();
  const old = existing || {};
  return {
    // 商品唯一键沿用 model（与 importProducts / getProducts 一致），缺省回退到 model
    id: model,
    model: model,
    categoryId: categoryId,
    categoryName: String(p.categoryName || '').trim().slice(0, 30),
    brand: String(p.brand || '').trim().slice(0, 20),
    summary: String(p.summary || '').trim().slice(0, 1000),
    images: cleanImages(p.images),
    thumb: '', // 由下方内联生成回填（或保持原值，见 main）
    params: cleanParams(p.params),
    unit: String(p.unit || '').trim().slice(0, 10),
    // 🚨 三档价一律「没填就沿用旧值」，绝不用 0 顶替（见 numOrNull 注释）
    retailPrice: pickPrice(p.retailPrice, old.retailPrice),
    wholesalePrice: pickPrice(p.wholesalePrice, old.wholesalePrice),
    dealerPrice: pickPrice(p.dealerPrice, old.dealerPrice),
    stock: toNum(p.stock),
    updatedAt: db.serverDate(),
    deletedAt: _.remove()   // 重新保存即「复活」：清掉软删除标记
  };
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
  const { OPENID } = cloud.getWXContext();
  const docs = await findUserDocs(OPENID);
  if (!docs.some(function (u) { return u && u.role === 'admin'; })) return { success: false, errMsg: '无权限' };

  const p = event.product || {};
  // 型号/类别先校验（buildDoc 要用它们定位文档，顺序不能反）
  const model = String(p.model || '').trim();
  const categoryId = String(p.categoryId || '').trim();
  if (!model) return { success: false, errMsg: '型号不能为空' };
  if (!categoryId) return { success: false, errMsg: '请选择商品类别' };

  const col = db.collection('products');

  try {
    // 解析目标文档：优先按 _id / id（=model）命中，否则按 categoryId+model upsert。
    // 注意：商品的 id 字段沿用 model，但文档主键 _id 是云自动生成的；
    // 编辑时前端回传的 id 实为 model，必须同时匹配 {id:model} 才能落到真实文档，
    // 否则 col.doc(model).update() 会因 _id 不匹配而静默 0 行
    //（表现为「保存成功，但库里没变」）。
    let targetId = null;
    let existing = null;
    if (event.id) {
      const hit = await col.where(_.or([{ _id: String(event.id) }, { id: String(event.id) }])).limit(1).get();
      if (hit.data && hit.data.length) { targetId = hit.data[0]._id; existing = hit.data[0]; }
    }
    if (!targetId) {
      const hit = await col.where({ categoryId: categoryId, model: model }).limit(1).get();
      if (hit.data && hit.data.length) { targetId = hit.data[0]._id; existing = hit.data[0]; }
    }

    // 🚨 必须把 existing 交给 buildDoc：三档价「没填」时要沿用旧值，
    //    否则一次「只改参数」的保存会把成本价/经销价清零（审计 P0-7）。
    const doc = buildDoc(p, existing);
    // 零售价是取价兜底档，为 0 等于这件商品无法下单（createOrder 现在会直接拦）。
    // 存量里 retailPrice=0 的老商品，管理员进编辑页保存时会在这里被要求补价。
    if (!(Number(doc.retailPrice) > 0)) {
      return { success: false, errMsg: '零售价必须大于 0（成本价 / 经销商价可以留空 = 不设该档）' };
    }
    // 缩略图：单品保存内联生成（批量导入走 genThumbs 接力，避免同步撞 3s 超时）。
    //   · 原图是云文件且（图片变了 / 还没有 thumb）→ 重新生成；
    //   · 图片没变且有旧 thumb → 直接沿用，避免每次编辑都重传产生孤儿文件。
    const firstImg = (doc.images && doc.images[0]) || '';
    const oldImg = (existing && existing.images && existing.images[0]) || '';
    const oldThumb = (existing && existing.thumb) || '';
    let thumbVal = '';
    if (firstImg.indexOf('cloud://') === 0 && (firstImg !== oldImg || !oldThumb)) {
      try { thumbVal = await genThumb(firstImg); } catch (e) { /* 缩略图失败不阻断主保存 */ }
    }
    // 🚨 图片被删光时必须把 thumb 一起清掉：`thumbVal || oldThumb` 会回落到旧缩略图，
    //    于是商品变成 images: [] 而 thumb 还在 —— 列表卡片继续显示那张已经删掉的图。
    //    卡片取的是 `thumb || images[0]`，thumb 清空后自然回落（此时 images 也为空 → 显示占位）。
    const noImageLeft = !(doc.images && doc.images.length);
    doc.thumb = noImageLeft ? '' : (thumbVal || oldThumb || '');
    // 无图打标：占位给 genThumbs 跳过；补图后清掉标记让缩略图回填还能轮到它
    doc.thumbNoImg = noImageLeft;
    if (targetId) {
      await col.doc(targetId).update({ data: doc });
      // 旧图 / 旧缩略图不再被这件商品引用 → 从云存储真删掉。
      // 不删的话每换一次图就留一份孤儿：原图 + 300px 缩略图，反复换很快就白占配额。
      // 🚨 判断依据是「新列表里没有它」，不是「本次请求没传它」——没传时 buildDoc 会沿用旧值。
      const gone = (((existing && existing.images) || []).filter(function (f) {
        return f && (doc.images || []).indexOf(f) < 0;
      }));
      if (oldThumb && oldThumb !== doc.thumb) gone.push(oldThumb);
      await purgeFiles(gone);
      return { success: true, id: targetId, updated: true, purged: gone.length };
    }
    const added = await col.add({ data: doc });
    return { success: true, id: added._id, updated: false };
  } catch (e) {
    return { success: false, errMsg: '保存失败：' + (e.message || e) };
  }
};
