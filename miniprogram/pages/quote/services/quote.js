// pages/quote/services/quote.js
// 报价单相关服务封装。仅被 pages/quote 分包内页面使用，故随分包下沉，
// 避免「主包内存在主包未使用的 JS 文件」导致代码质量校验不通过。
const { callFunction } = require('../../../utils/cloud');

// 生成报价单：服务端强制成本列=成本价、单价=零售价，其他档位不写入对外单据
async function createQuote(items, options) {
  return callFunction('createQuote', { items, options });
}

module.exports = { createQuote };
