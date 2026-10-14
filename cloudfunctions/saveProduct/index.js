// cloudfunctions/saveProduct/index.js
// 管理员单品全量保存（新增 / 更新合一）：放开 model/summary/params/brand 之外，
// 也允许维护 price 三档、库存、图片、摘要——商品管理页是管理员维护商品的主入口，
// 与「下单详情里改价」是两回事（后者走订单折扣，不碰商品底价）。
// 白名单 + 数值清洗，杜绝任意字段写入；未带 id 时按 categoryId+model upsert，避免重复建档。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function toNum(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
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

function buildDoc(p) {
  const categoryId = String(p.categoryId || '').trim();
  const model = String(p.model || '').trim();
  return {
    // 商品唯一键沿用 model（与 importProducts / getProducts 一致），缺省回退到 model
    id: model,
    model: model,
    categoryId: categoryId,
    categoryName: String(p.categoryName || '').trim().slice(0, 30),
    brand: String(p.brand || '').trim().slice(0, 20),
    summary: String(p.summary || '').trim().slice(0, 200),
    images: cleanImages(p.images),
    params: cleanParams(p.params),
    unit: String(p.unit || '').trim().slice(0, 10),
    retailPrice: toNum(p.retailPrice),
    wholesalePrice: toNum(p.wholesalePrice),
    dealerPrice: toNum(p.dealerPrice),
    stock: toNum(p.stock),
    updatedAt: db.serverDate()
  };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || me.role !== 'admin') return { success: false, errMsg: '无权限' };

  const p = event.product || {};
  const doc = buildDoc(p);
  if (!doc.model) return { success: false, errMsg: '型号不能为空' };
  if (!doc.categoryId) return { success: false, errMsg: '请选择商品类别' };

  const col = db.collection('products');

  try {
    // 解析目标文档：优先按 _id / id（=model）命中，否则按 categoryId+model upsert。
    // 注意：商品的 id 字段沿用 model，但文档主键 _id 是云自动生成的；
    // 编辑时前端回传的 id 实为 model，必须同时匹配 {id:model} 才能落到真实文档，
    // 否则 col.doc(model).update() 会因 _id 不匹配而静默 0 行
    //（表现为「保存成功，但库里没变」）。
    let targetId = null;
    if (event.id) {
      const hit = await col.where(_.or([{ _id: String(event.id) }, { id: String(event.id) }])).limit(1).get();
      if (hit.data && hit.data.length) targetId = hit.data[0]._id;
    }
    if (!targetId) {
      const hit = await col.where({ categoryId: doc.categoryId, model: doc.model }).limit(1).get();
      if (hit.data && hit.data.length) targetId = hit.data[0]._id;
    }
    if (targetId) {
      await col.doc(targetId).update({ data: doc });
      return { success: true, id: targetId, updated: true };
    }
    const added = await col.add({ data: doc });
    return { success: true, id: added._id, updated: false };
  } catch (e) {
    return { success: false, errMsg: '保存失败：' + (e.message || e) };
  }
};
