// cloudfunctions/updateProduct/index.js
// 管理员单品编辑：仅放行 model / summary / params / brand 四个字段，
// 价格与库存等敏感字段不在此处开放，避免被误改。
// 前端在落库前已弹确认框，此处为最终落库（管理员专属）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 允许被前端提交的字段（白名单，杜绝任意字段写入）
const ALLOWED = ['model', 'summary', 'params', 'brand'];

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
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID)))) return { success: false, errMsg: '无权限' };

  const { id, patch } = event;
  if (!id || !patch || typeof patch !== 'object') return { success: false, errMsg: '参数缺失' };

  const data = { updatedAt: db.serverDate(), deletedAt: _.remove() };   // 编辑即复活：清掉软删除标记
  ALLOWED.forEach(function (k) {
    if (patch[k] === undefined) return;
    if (k === 'params') {
      // 参数：必须为 {label, value} 数组，逐条清洗，避免脏数据进入列表/报价单
      data.params = Array.isArray(patch.params)
        ? patch.params
            .filter(function (x) { return x && (x.label || x.value); })
            .map(function (x) { return { label: String(x.label || ''), value: String(x.value != null ? x.value : '') }; })
        : [];
    } else if (k === 'brand') {
      data.brand = String(patch.brand || '');
    } else {
      data[k] = String(patch[k] || '');
    }
  });

  try {
    const col = db.collection('products');
    // 🚨 商品文档的 `id` 字段=model，主键 `_id` 是云自动生成的；前端回传的 id 实为 model，
    //    直接 `doc(id).update()` 会因 _id 不匹配**静默 0 行**却仍返回成功
    //    （表现为「保存成功，但库里没变」——正是本函数此前的线上问题）。
    //    与 saveProduct 同口径：先按 {_id} / {id} 解析出真实主键，命中后再更新。
    const hit = await col.where(_.or([{ _id: String(id) }, { id: String(id) }])).limit(1).get();
    if (!hit.data || !hit.data.length) return { success: false, errMsg: '商品不存在（id=' + id + '）' };
    const targetId = hit.data[0]._id;

    await col.doc(targetId).update({ data });

    // 🚨 关键写回读校验：save 不报错 ≠ 落库。写回后逐字段回读，不一致绝不上报成功。
    const back = (await col.doc(targetId).get()).data || {};
    for (let i = 0; i < ALLOWED.length; i++) {
      const k = ALLOWED[i];
      if (data[k] === undefined) continue;
      const ok = (k === 'params')
        ? JSON.stringify(back.params || []) === JSON.stringify(data.params || [])
        : String(back[k] === undefined ? '' : back[k]) === String(data[k]);
      if (!ok) return { success: false, errMsg: '回读校验不一致（' + k + '），请重试' };
    }
    return { success: true, id: targetId };
  } catch (e) {
    return { success: false, errMsg: '更新失败：' + (e.message || e) };
  }
};
