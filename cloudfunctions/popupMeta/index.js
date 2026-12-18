// 云函数 popupMeta：首页运营弹窗（站内页跳转）的配置读写
//  · get   ：所有人可读 —— 首页每次进都要判断「该不该弹」，必须人人能取。
//            文档不存在时 doc().get() 会抛异常（不是返回 null），必须 catch 后给空配置。
//  · save  ：仅管理员。整包覆盖写 config.homePopup（doc().set() 对不存在的文档自动创建）。
//  · check ：本人可调（openid 只从上下文取，不接受入参）—— 判断「我买过这些型号没有」。
//            只有候选弹窗里真的声明了 boughtModels 时前端才会调它，不是每次首页都查。
//  · searchProducts：仅管理员。给「跳转到某个具体商品」用的型号/名称搜索
//            （商品库几千款，绝不能整包下发给管理端自己筛）。
//
// 数据结构：config 集合 doc('homePopup') =
//   {
//     enabled: Boolean,            // 总开关：关掉 = 所有弹窗都不弹（比逐个关更不容易忘）
//     items: [{
//       id, enabled, image, imageW, imageH,   // 图片走云存储，这里只存 fileID + 原始宽高
//       showText, showBtn, showSub,           // 展示开关（全关 = 纯图片广告；缺字段视为 true）
//       title, desc, btnText, subText,        // 文案（desc 支持换行，最多 120 字）
//       action: {
//         type: 'page',
//         target: '/pages/auth/apply',        // 纯页面路径，可为 ''（不跳转）
//         productId, productModel             // 仅 target='/pages/product/detail' 时有意义
//       },
//       audience: [String],                   // 多选人群（任一命中即弹）：all/guest/member/uncertified/certified/dealer/admin；空数组=所有人；老数据单字符串兼容
//       boughtModels: [String],               // 买过其中任一型号就不再弹（归一化存）
//       stopAfterClick: Boolean,              // 点过按钮后永久不再弹
//       priority: Number,                     // 多个弹窗排队时大的先弹
//       startAt, endAt                        // 毫秒时间戳，0 = 不限
//     }],
//     updatedAt
//   }
//
// 🚨 为什么图不进数据库：配置文档是所有用户进首页都要读的热点，单文档上限 1MB。
//    把图片塞进去等于把首页首屏拖死。这里只存 fileID（≤300 字符）。
// 🚨 为什么 target 必须过白名单：这个字符串最终会被 wx.navigateTo 直接执行。
//    允许管理员手填 = 一个错别字换来「点了没反应」，填到 tabBar 页还会直接报错。
//    白名单由本函数统一下发给前端，管理页的选择器和首页跳转前的校验读同一份，不存在两套口径。
// 🚨 型号归一化与前端 utils/popup.js、管理页 admin/popup 必须逐字一致：
//    只去空白 + 转大写，**绝不折叠 - 和 _**（否则 AB-100 与 AB100 会被当成同一款）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 允许作为跳转目标的站内页面（唯一真源）
// tab:true 的页面必须用 wx.switchTab 打开，用 navigateTo 会直接失败 —— 前端据此分流。
// product:true 表示这个目标还需要一个商品 id（由管理端搜索选定），
// 前端据此在「点击后跳转到」下面多显示一行「选择商品」。
// 🚨 商品 id 单独存 action.productId，**绝不拼进 target**：
//    白名单是按路径整串比对的，一旦 target 变成 '/pages/product/detail?id=xxx'，
//    白名单永远命中不了 → 所有商品弹窗都会被判成非法目标静默丢弃。
const TARGETS = [
  { path: '/pages/auth/apply', label: '工程商认证', tab: false },
  { path: '/pages/product/detail', label: '指定商品详情', tab: false, product: true },
  { path: '/pages/quote/generate', label: '快速报价', tab: false },
  { path: '/pages/order/list', label: '我的订单', tab: false },
  { path: '/pages/company/company', label: '公司成员', tab: false },
  { path: '/pages/cart/cart', label: '购物车', tab: true },
  { path: '/pages/mine/mine', label: '我的', tab: true },
  { path: '/pages/index/index', label: '产品首页', tab: true }
];

// 🚨 v1.5.43 起 audience 是**数组**（多选人群，任一命中即弹）；
//    'all' 与其他档互斥（勾了所有人其他勾选无意义，归一化时直接收敛成 ['all']）。
//    兼容老数据：单字符串按单元素数组处理；空数组 = 所有人。
const AUDIENCES = ['all', 'guest', 'member', 'uncertified', 'certified', 'dealer', 'admin'];

// audience 归一化：接受数组（新）或单字符串（老数据），统一回数组。
// 白名单外的值一律剔除，绝不让前端任意字符串落库 —— 与 SORT_MODES 同一纪律。
function normAudience(v) {
  const raw = Array.isArray(v) ? v : [v];
  const out = [];
  (raw || []).forEach(function (x) {
    const k = String(x == null ? '' : x).trim();
    if (AUDIENCES.indexOf(k) >= 0 && out.indexOf(k) < 0) out.push(k);
  });
  if (out.indexOf('all') >= 0) return ['all'];   // 「所有人」吞掉其他勾选
  return out;   // 空数组 = 所有人（与 'all' 同义）
}
const MAX_ITEMS = 5;
const MAX_MODELS = 20;
const MAX_MODEL_LEN = 60;
// 查「买过型号」时扫最近多少单：活动是近期的，没必要翻全部历史。
// 单人订单量远小于此；真要更早的单，调大这个数即可（每单只取 items，很轻）。
const ORDER_SCAN = 40;
// 商品搜索：返回条数与最少关键词长度。
// 至少要 2 个字：1 个字（比如「线」）命中面太大，正则全表扫既慢又没法用。
const SEARCH_LIMIT = 20;
const SEARCH_MIN_KW = 2;

// 管理员判定：users 集合历史上存在两套字段（云函数写 _openid，早期脚本只写 openid）。
// 只查 _openid 会让早期档案的管理员被判成非管理员，故两者并集，任一条 role=admin 即通过。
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
async function isAdminOpenid(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  if (!openid) return false;
  try {
    const r = await db.collection('users')
      .where(_.or([{ _openid: openid }, { openid: openid }]))
      .get();
    const list = (r && r.data) || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].role === 'admin') return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

function str(v, max) {
  const s = String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim();
  return s.slice(0, max);
}
// 正文（说明）允许多行：只折叠行尾空格与 3 个以上连续换行，
// 不把 \n 压成空格 —— 运营在后台敲的分段就是最终展示效果。
function strMulti(v, max) {
  return String(v == null ? '' : v)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[\s]+|[\s]+$/g, '')
    .slice(0, max);
}
// 型号归一化：只去空白 + 转大写（与前端 utils/popup.js 逐字一致）
function normModel(v) {
  return String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase();
}
function normModels(arr) {
  const out = [];
  const seen = {};
  (Array.isArray(arr) ? arr : []).forEach(function (x) {
    const k = normModel(x).slice(0, MAX_MODEL_LEN);
    if (!k || seen[k]) return;
    seen[k] = 1;
    if (out.length < MAX_MODELS) out.push(k);
  });
  return out;
}
function num(v, def, min, max) {
  const n = Number(v);
  if (!isFinite(n)) return def;
  if (n < min) return min;
  if (n > max) return max;
  return Math.round(n);
}

// 商品 id 会被拼成 '/pages/product/detail?id=xxx' 交给 wx.navigateTo。
// 这里只做「不破坏 URL」的清洗：长度截断 + 拒绝 ? & # / 空格 引号 反斜杠 %。
// 🚨 不能只留字母数字：商品业务 id 可能就是型号（含 - _ 点），那是最常见的一种。
function cleanId(v) {
  const s = String(v == null ? '' : v).trim().slice(0, 64);
  if (/[&?#/\s"'<>\\%]/.test(s)) return '';
  return s;
}

// 查商品是否存在。三种结果必须分开，不能合并成一个布尔：
//   null      确认不存在（已删除 / 查无此货）→ 目标降级为不跳转
//   undefined 查询本身失败（超时 / 网络）→ **保留**运营配好的 id，不能因一次抖动抹掉配置
//   object    存在
// 商品主键历史上是 `id: p.id || p._id`（getProducts 也是按这两个并集查），必须同样并集。
async function findProduct(pid) {
  const id = cleanId(pid);
  if (!id) return null;
  try {
    const r = await db.collection('products')
      .where(_.or([{ id: id }, { _id: id }]))
      .field({ id: true, model: true, name: true, deletedAt: true })
      .limit(1)
      .get();
    const p = (r && r.data && r.data[0]) || null;
    if (!p) return null;
    if (p.deletedAt) return null;      // 软删除（deletedAt 是数字 1，不是时间戳）
    return p;
  } catch (e) {
    return undefined;
  }
}

// 正则转义：运营搜「RG-S2910(24口)」时括号会被当成分组，搜不到还报错
function escRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// 时间窗：管理端只选日期，这里统一成「当天 00:00:00」与「当天 23:59:59」，
// 否则结束日当天一整天都弹不出来（初版踩过的坑）。
function dayStart(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  const d = new Date(n);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function dayEnd(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  const d = new Date(n);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  const doc = db.collection('config').doc('homePopup');

  if (ev.action === 'get') {
    try {
      const r = await doc.get();
      const d = (r && r.data) || {};
      return {
        success: true,
        enabled: d.enabled !== false,   // 缺字段视为开（老数据兼容），显式 false 才关
        items: Array.isArray(d.items) ? d.items : [],
        updatedAt: Number(d.updatedAt) || 0,
        targets: TARGETS
      };
    } catch (e) {
      // 从未配置过：返回空配置而不是报错，首页直接不弹
      return { success: true, enabled: true, items: [], updatedAt: 0, targets: TARGETS };
    }
  }

  // ── check：我买过这些型号吗 ─────────────────────────────────
  // 只在候选弹窗声明了 boughtModels 时被调用（前端用 needsBoughtCheck 判），
  // 结果由前端缓存 6 小时 —— 首页不能因为「一个可选条件」每次都查订单。
  // 🚨 openid 只从上下文取，绝不接受入参：否则任何人都能查别人买过什么。
  // 🚨 代客单的 _openid 是开单管理员，客户要认领得看 forCustomer.linkedOpenid ——
  //    只查 _openid 会让「管理员替客户开的活动单」不算客户买过，弹窗照弹。
  if (ev.action === 'check') {
    if (!OPENID) return { success: true, boughtModels: [], scanned: 0 };
    const wanted = normModels(ev.models);
    if (!wanted.length) return { success: true, boughtModels: [], scanned: 0 };

    const col = db.collection('orders');
    // 先按时间倒序（活动都看近期单）；万一 createdAt 没有索引/排序报错，
    // 退化成不排序的同一个查询 —— 宁可范围粗一点，也不能让条件永远「查不到」。
    const fetch = function (where) {
      const base = function () {
        return col.where(where).field({ items: true, createdAt: true });
      };
      return base().orderBy('createdAt', 'desc').limit(ORDER_SCAN).get()
        .then(function (r) { return (r && r.data) || []; })
        .catch(function () {
          return base().limit(ORDER_SCAN).get()
            .then(function (r) { return (r && r.data) || []; })
            .catch(function () { return []; });
        });
    };

    const rows = [];
    const seen = {};
    const push = function (list) {
      (list || []).forEach(function (o) {
        if (!o || !o._id || seen[o._id]) return;
        seen[o._id] = 1;
        rows.push(o);
      });
    };
    // 两个来源并行；任一路失败都只影响它自己，不连坐
    const both = await Promise.all([
      fetch({ _openid: OPENID }),
      fetch({ 'forCustomer.linkedOpenid': OPENID })
    ]);
    push(both[0]);
    push(both[1]);

    const want = {};
    wanted.forEach(function (m) { want[m] = 1; });
    const hit = {};
    let scanned = 0;
    rows.forEach(function (o) {
      const items = Array.isArray(o.items) ? o.items : [];
      scanned += items.length;
      items.forEach(function (it) {
        const k = normModel(it && it.model);
        if (k && want[k]) hit[k] = 1;
      });
    });

    return {
      success: true,
      boughtModels: Object.keys(hit),
      scanned: scanned
    };
  }

  // ── searchProducts：给弹窗挑一个具体商品 ──────────────────────
  // 商品库几千款，管理端不可能整包拉下来自己筛（getProducts 是给首页货架用的，
  // 管理员的身份分支还要带三档价，跑一次就是全量 + 重活）。这里只做一次窄查询。
  // 🚨 仅管理员：搜索结果虽只有型号与名称，但这是管理侧能力，不该向任何登录用户开放。
  if (ev.action === 'searchProducts') {
    if (!OPENID) return { success: false, errMsg: '未登录' };
    if (!(await isAdminOpenid(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };

    const kw = str(ev.keyword, 40);
    if (kw.length < SEARCH_MIN_KW) {
      return { success: true, list: [], hint: '至少输入 ' + SEARCH_MIN_KW + ' 个字（型号片段也行）' };
    }

    const rx = db.RegExp({ regexp: escRx(kw), options: 'i' });
    try {
      const r = await db.collection('products')
        .where(_.or([{ model: rx }, { name: rx }]))
        .field({ id: true, model: true, name: true, brand: true, retailPrice: true, visHidden: true, deletedAt: true })
        .limit(SEARCH_LIMIT)
        .get();

      const list = ((r && r.data) || []).filter(function (p) {
        return p && !p.deletedAt;      // 已删除的选了也点不进去
      }).map(function (p) {
        return {
          id: String(p.id || p._id || ''),
          model: String(p.model || ''),
          name: String(p.name || ''),
          brand: String(p.brand || ''),
          retailPrice: Number(p.retailPrice) || 0,
          // 已隐藏商品前台货架看不到，选了等于把人送到一个「列表里没有」的页面。
          // 不拦（可能是运营故意直达），但要在选择器里标出来。
          hidden: p.visHidden === 1
        };
      }).filter(function (p) { return !!p.id; });

      return { success: true, list: list, keyword: kw };
    } catch (e) {
      return { success: false, errMsg: '搜索失败：' + ((e && e.message) || String(e)) };
    }
  }

  if (ev.action === 'save') {
    if (!OPENID) return { success: false, errMsg: '未登录' };
    if (!(await isAdminOpenid(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };

    const okPath = {};
    TARGETS.forEach(function (t) { okPath[t.path] = t; });

    const raw = Array.isArray(ev.items) ? ev.items : [];
    const seen = {};
    const items = [];
    const now = Date.now();
    const warns = [];

    // 先并行把「指定商品」要用的商品查完，再进同步循环 ——
    // 循环里不能 await（否则 5 条弹窗就是 5 次串行 IO，逼近 3 秒超时）。
    const needPid = [];
    raw.forEach(function (m) {
      const t = m && m.action ? okPath[String(m.action.target || '')] : null;
      if (!t || !t.product) return;
      const pid = cleanId(m.action.productId);
      if (pid && needPid.indexOf(pid) < 0) needPid.push(pid);
    });
    const found = {};
    await Promise.all(needPid.map(function (pid) {
      return findProduct(pid).then(function (p) { found[pid] = p; });
    }));

    raw.forEach(function (m) {
      if (!m || items.length >= MAX_ITEMS) return;

      // 目标页面：必须在白名单内，**空值合法**（纯图片广告，点图只关闭）。
      // 白名单外的静默丢弃 target（弹窗仍可展示，只是点了不跳转 ——
      // 比整条配置保存失败更不容易让人白干）。
      const rawTarget = String((m.action && m.action.target) || '');
      const tgt = okPath[rawTarget];
      let target = tgt ? rawTarget : '';
      let productId = '';
      // 型号与名称只作「快照」用途：管理端列表要靠它显示「这条弹窗指向哪一款」，
      // 光看一个 id 谁也对不上号。真跳转只认 productId，不依赖这两个字段。
      let productModel = '';
      let productName = '';

      // 商品详情目标：必须带一个真实存在的商品 id，否则点进去是「商品不存在」。
      // 三种情况分开处理（见 findProduct 注释），查询失败时保留运营已经配好的值。
      if (tgt && tgt.product) {
        const pid = cleanId(m.action.productId);
        if (!pid) {
          target = '';     // 选了「商品详情」却没选商品 = 死链，直接降级为不跳转
        } else if (found[pid] === undefined) {
          productId = pid;
          productModel = str(m.action.productModel, 40);
          productName = str(m.action.productName, 40);
        } else if (found[pid]) {
          productId = pid;
          productModel = str(found[pid].model, 40);
          productName = str(found[pid].name, 40);
        } else {
          target = '';
          if (warns.length < 3) warns.push('「' + (str(m.title, 24) || '未命名弹窗') + '」指定的商品已不存在，已改为不跳转');
        }
      }

      // 图片：只放行云存储 fileID 与 https 直链，绝不放行 javascript:/data:
      // （这个值会被直接塞进 <image src>）
      let image = String(m.image == null ? '' : m.image).trim().slice(0, 300);
      if (!/^(cloud:\/\/|https:\/\/)/.test(image)) image = '';
      if (!image) return;   // 没有图的弹窗没有意义，直接跳过（不是报错）

      // id：编辑已有项时前端原样带回；新增项由服务端生成，保证唯一且稳定
      //（频控状态按 id 存本地，id 一变就等于重置了「今天不再提示」）
      let id = str(m.id, 40).replace(/[^A-Za-z0-9_-]/g, '');
      if (!id || seen[id]) id = 'p' + now.toString(36) + Math.random().toString(36).slice(2, 6);
      seen[id] = 1;

      const startAt = dayStart(m.startAt);
      const endAt = dayEnd(m.endAt);

      // 展示开关：老数据没有这些字段 → 视为 true（否则升级后所有弹窗的文字突然消失）
      const showText = m.showText !== false;
      const showBtn = m.showBtn !== false;
      const showSub = m.showSub !== false;

      items.push({
        id: id,
        enabled: m.enabled !== false,
        image: image,
        imageW: num(m.imageW, 0, 0, 20000),
        imageH: num(m.imageH, 0, 0, 20000),
        // 三个开关全关 = 纯图片广告。文字字段照样存下来：
        // 运营把开关打开就能恢复，不用重新打一遍文案。
        showText: showText,
        showBtn: showBtn,
        showSub: showSub,
        title: str(m.title, 24),
        // 正文从 60 字单行放宽到 120 字且保留换行：后台要能自己「排版」，
        // 而不是只能在一条 60 字的横线里塞话。
        desc: strMulti(m.desc, 120),
        btnText: str(m.btnText, 10) || '去看看',
        subText: str(m.subText, 10) || '今天不再提示',
        // 商品 id 与 target 分开存：白名单只认路径，永远不被 query 污染。
        // 非商品目标一律清空 productId，避免「切回认证页了还留着一个旧商品 id」。
        action: {
          type: 'page',
          target: target,
          productId: productId,
          productModel: productModel,
          productName: productName
        },
        audience: normAudience(m.audience),
        // 投放条件：买过这些型号就不再弹 + 点过按钮后永久退场
        boughtModels: normModels(m.boughtModels),
        stopAfterClick: !!m.stopAfterClick,
        priority: num(m.priority, 10, 0, 999),
        startAt: (startAt && (!endAt || startAt <= endAt)) ? startAt : 0,
        endAt: endAt
      });
    });

    const payload = {
      enabled: ev.enabled !== false,
      items: items,
      updatedAt: now
    };

    try {
      await doc.set({ data: payload });
    } catch (e) {
      return { success: false, errMsg: '保存失败：' + ((e && e.message) || String(e)) };
    }

    // 写后回读：doc().set() 偶发静默失败（历史上 where().update() 就踩过 0 行不报错），
    // 不回读等于把「保存成功」的假话告诉管理员。
    // 🚨 除了条数，还要比对每条的目标：商品 id 是嵌在 action 里的二级字段，
    //    整包写入时若被裁剪，条数一样、内容却没了 —— 只数字数会给出假的「已保存」。
    const sig = function (arr) {
      return (arr || []).map(function (x) {
        const a = (x && x.action) || {};
        return String(a.target || '') + '|' + String(a.productId || '');
      }).join('~');
    };
    try {
      const chk = await doc.get();
      const d = (chk && chk.data) || {};
      const n = Array.isArray(d.items) ? d.items.length : -1;
      if (n !== items.length
        || (d.enabled !== false) !== (payload.enabled !== false)
        || sig(d.items) !== sig(items)) {
        return { success: false, errMsg: '保存未生效（云端回读不一致，请重试）' };
      }
    } catch (e) {
      return { success: false, errMsg: '保存后无法回读，请重试' };
    }

    return { success: true, enabled: payload.enabled, items: items, updatedAt: now, warnings: warns };
  }

  return { success: false, errMsg: '未知操作' };
};
