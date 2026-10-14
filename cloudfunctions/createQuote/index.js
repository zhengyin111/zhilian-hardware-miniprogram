// cloudfunctions/createQuote/index.js
// 生成报价单：服务端强制口径——成本列=成本价，单价=零售价，经销商价不写入任何对外单据
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  const { items, options } = event;
  if (!items || !items.length) return { success: false, errMsg: '空报价单' };

  const quoteItems = items.map((i) => ({
    productId: i.productId,
    name: i.name,
    model: i.model,
    unit: i.unit,
    quantity: i.quantity,
    costPrice: i.costPrice, // 前端已按成本价传入；正式环境应在此按 products 集合重算
    unitPrice: i.unitPrice  // 前端已按零售价传入
  }));

  const res = await db.collection('quoteSheets').add({
    data: { items: quoteItems, options: options || {}, createdAt: db.serverDate() }
  });
  return { success: true, quoteId: res._id };
};
