// cloudfunctions/getProducts/index.js
// 按账号身份下发商品：零售价公开；工程商/经销商价仅授权后返回（前端无法越权看到）
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { categoryId, productId } = event;

  // 1. 身份：集合可能尚未初始化（首次启动 initData 未跑成功），
  //    此时按访客处理，不让整个请求失败。
  let auth = { wholesale: false, dealer: false };
  let dealerBrands = [];
  let isAdmin = false;
  let dealerAll = false;   // 经销商已授权但未放通具体品牌 → 按全品牌下发
  let dbReady = true;
  try {
    const uRes = await db.collection('users').where({ _openid: OPENID }).get();
    const u = uRes.data[0];
    if (u) {
      auth = u.pricesAuthorized || auth;
      dealerBrands = auth.dealerBrands || [];
      isAdmin = u.role === 'admin';

      // 🚨 角色即权限（与 login 云函数同口径，纯加法）：
      // 价目权限存在 users.pricesAuthorized，历史数据里存在「改了 role 却没同步它」的账号，
      // 那会导致工程商在这条链路上被判成无权限 → 不下发 wholesalePrice →
      // 商品卡只剩零售价一档，与管理员看到的三档价完全不同。这里按角色兜底补齐。
      if (isAdmin) {
        auth.wholesale = true;
        auth.dealer = true;
      } else if (u.role === 'wholesaler') {
        auth.wholesale = true;                       // 工程商：成本价
      } else if (u.role === 'dealer') {
        auth.wholesale = true;
        auth.dealer = true;                          // 经销商：成本价 + 经销商价
        if (!dealerBrands.length) dealerAll = true;  // 未放通品牌 → 全品牌（否则一档都看不到）
      }
    }
  } catch (e) {
    dbReady = false;
  }

  // 2. 商品列表：集合不存在时返回空列表 + dbReady:false，
  //    由前端 services/product.js 用本地示例数据兜底，页面不会是空白。
  let list = [];
  if (dbReady) {
    try {
      // 前端已改为「一次取全量、本地按分类过滤」，这里必须分批 skip 拉取：
      // 云数据库单次 get 有条数上限，不分批的话商品一多列表就会被截断。
      // ⚠️ 必须是 100：云函数端单次 get 的上限就是 100 条，此处填大于 100 不会多拿，
      //    反而会让下面的「取不满即结束」判断误判成已取完 —— 商品超过 100 款时会静默丢数据。
      const LIMIT = 100;
      const MAX_SKIP = 20000; // 安全阀，防止异常情况下无限循环
      const buildQuery = () => {
        let q = db.collection('products');
        // ⚠️ 必须同时匹配 id 与 _id：列表下发时用的是 `id: p.id || p._id`，
        // 老数据/部分导入数据只有文档 _id 而没有显式 id 字段，若这里只查 id，
        // 详情页拿到的 productId 就永远匹配不上 → 返回空列表 → 前端报「商品不存在」。
        if (productId) q = q.where(_.or([{ id: productId }, { _id: productId }]));
        else if (categoryId) q = q.where({ categoryId });
        return q;
      };

      let rows = [];
      for (let skip = 0; skip <= MAX_SKIP; skip += LIMIT) {
        const res = await buildQuery().skip(skip).limit(LIMIT).get();
        rows = rows.concat(res.data);
        if (res.data.length < LIMIT) break;
      }

      list = rows.map((p) => {
        const item = {
          // 老数据可能只写了文档 _id 而没有显式 id 字段，这里兜底，
          // 否则前端拿到 id:undefined，详情页 / 购物车 key / 下单查价会全线失效。
          id: p.id || p._id,
          name: p.name,
          model: p.model,
          categoryId: p.categoryId || '',
          brand: p.brand || '',
          summary: p.summary,
          images: p.images || [],
          params: p.params || [],
          unit: p.unit || '',
          stock: p.stock || 0,
          retailPrice: p.retailPrice
        };
        if (auth.wholesale) item.wholesalePrice = p.wholesalePrice;
        // 经销商价按品牌放通：仅当该商品品牌在放通列表内才下发经销商价
        // 管理员全品牌放通，不受 dealerBrands 快照限制（新导入品牌也能即时看到）
        if (isAdmin || dealerAll || (auth.dealer && p.brand && dealerBrands.indexOf(p.brand) >= 0)) {
          item.dealerPrice = p.dealerPrice; // 仅本人可见，不下发给对外单据
        }
        return item;
      });
    } catch (e) {
      dbReady = false;
    }
  }

  return { list: list, dbReady: dbReady };
};
