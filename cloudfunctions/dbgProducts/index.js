// cloudfunctions/dbgProducts/index.js —— 临时调试用，定位「每类各剩一个删不掉」问题。
// 模拟 deleteProduct 的 _.or([{_id:_.in([sentId])},{id:_.in([sentId])}]) 查询，
// 看每个商品按「前端实际会传的 sentId」是否能被查到；并统计 id 字段分布。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async () => {
  let all = [];
  try {
    const r = await db.collection('products').limit(1000).get();
    all = r.data || [];
  } catch (e) {
    return { error: String(e && e.message || e) };
  }

  const byCat = {};
  let notFoundByOr = 0;
  const problem = [];
  const idSample = {};

  all.forEach((d) => {
    const cn = d.categoryName || d.categoryId || '(未知)';
    if (!byCat[cn]) byCat[cn] = { total: 0, idIsModel: 0, idIsUndefined: 0, idIsOther: 0, sentIdNotMatch: 0 };
    const b = byCat[cn];
    b.total++;

    const sentId = (d.id != null && String(d.id) !== '') ? d.id : d._id;
    const found = (d._id === sentId) || (d.id === sentId);
    if (!found) {
      b.sentIdNotMatch++;
      notFoundByOr++;
      if (problem.length < 40) problem.push({ _id: d._id, id: d.id, model: d.model, categoryName: cn, sentId: sentId });
    }
    if (d.id === d.model) b.idIsModel++;
    else if (d.id == null || d.id === '') b.idIsUndefined++;
    else { b.idIsOther++; if (!idSample[cn]) idSample[cn] = { id: d.id, model: d.model, _id: d._id }; }
  });

  return { total: all.length, byCat, notFoundByOr, problem, idSample };
};
