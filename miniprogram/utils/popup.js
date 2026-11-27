// utils/popup.js
// 首页运营弹窗的**决策层**：频控 / 排队 / 时机全部收敛在这里，页面只负责画和跳。
// 为什么单独抽出来：这套规则以后要复用到「我的」页、活动页，绝不能在每个页面里各写一遍
// —— 一处口径漂移，用户就会遇到「首页弹过一次，活动页又弹一次」。
//
// 规则（与服务端配置字段一一对应）：
//   · 每天最多 1 次：**全局**口径，不管有几个弹窗、哪个弹窗，每天合计只弹一次。
//     这是最容易被写错的一条 —— 按单个弹窗计数的话，配 3 个弹窗用户一天被弹 3 次。
//   · 单个弹窗每天 1 次：防止「同一个弹窗」在用户切走再回来时重复出现。
//   · 点「今天不再提示」→ 当天静默。
//   · 连续关闭 3 次（看到就关、从不点击）→ 静默 7 天，之后重新计数。
//   · 点过图片/按钮（转化）→ 该弹窗 7 天内不再弹，避免刚认证完又被劝去认证。
//   · 多个弹窗同时符合条件 → 按 priority 大→小取第一个，其余顺延到下次（排队）。
//
// ── v1.5.25 投放条件（audience / 抑制）────────────────────────
// 频控解决「别烦人」，条件解决「别弹给已经不需要的人」—— 一个已经认证成工程商的用户
// 每次进首页还被劝认证，是弹窗最先会掉的信任。两类条件分成两层实现，因为代价差一个量级：
//   · **身份条件**（是否已认证 / 是否经销商）→ 本机 globalData 已有，零网络成本，同步判；
//   · **行为条件**（买过某些活动型号）→ 必须查 orders，**只在候选弹窗真的声明了才查一次**，
//     结果缓存 6 小时（见 pages/index 的 loadBoughtModels），绝不给首屏加固定开销。
// 🚨 型号归一化口径（三处必须逐字一致：本文件 / popupMeta / admin/popup）：
//    只去空白 + 转大写，**绝不折叠 - 和 _** —— 折叠了 AB-100 与 AB100 会被当成同一款，
//    那是「买过 A 就不弹 B」的串货级误判。
//
// 🚨 状态只存本地 storage，不上云：这是「这台设备这个人」的观感偏好，
//    写到云端要读一次、写一次，为省一次弹窗多两次网络往返不值。
//    id 由服务端保证稳定，所以清缓存 = 重新算频次（可接受）。

const STATE_KEY = 'homePopupStateV1';
const DAY_MS = 24 * 60 * 60 * 1000;
const SILENT_AFTER_CLOSE_DAYS = 7;
const CLOSE_STREAK_LIMIT = 3;
const CLICK_QUIET_DAYS = 7;
const PRUNE_DAYS = 90;   // 超过 90 天没碰过的记录直接清掉，防止 storage 无限长

// 商品详情页：target 存纯路径，商品 id 单独存在 action.productId。
// 页面与弹窗共用这一份常量，避免两处各写一个字符串、改名时漏掉一处。
const PRODUCT_DETAIL_PATH = '/pages/product/detail';

// 把 action 解析成真正能交给 wx.navigateTo 的地址。
// - 普通页面：原样返回路径
// - 商品详情：拼 ?id=xxx（详情页 onLoad 读的是 options.id）
// - 没配目标 / 是非页面类型：返回 ''（纯图片广告，点图只关闭）
// 🚨 商品详情缺 productId 时返回 ''，绝不放一个 '/pages/product/detail' 裸路径出去 ——
//    那会把用户送进一个必定提示「商品不存在」的页面，比不跳转伤害大得多。
function actionUrl(action) {
  const a = action || {};
  if (a.type && a.type !== 'page') return '';
  const t = String(a.target || '');
  if (!t) return '';
  if (t === PRODUCT_DETAIL_PATH) {
    const id = String(a.productId == null ? '' : a.productId).trim();
    if (!id) return '';
    return t + '?id=' + encodeURIComponent(id);
  }
  return t;
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

// 本地日期键（YYYY-MM-DD）。**必须用本地时区**：
// 用 toISOString() 是 UTC，中国时区早上 8 点前会算成「昨天」，
// 表现为「凌晨弹过的弹窗，早上又弹一次」。
function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function nextDayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime() + DAY_MS;
}

function emptyState() {
  return { items: {}, lastAnyDay: '', updatedAt: 0 };
}

function loadState() {
  try {
    const s = wx.getStorageSync(STATE_KEY);
    if (s && typeof s === 'object' && s.items && typeof s.items === 'object') {
      return { items: s.items, lastAnyDay: s.lastAnyDay || '', updatedAt: Number(s.updatedAt) || 0 };
    }
  } catch (e) {}
  return emptyState();
}

function saveState(st) {
  try {
    st.updatedAt = Date.now();
    wx.setStorageSync(STATE_KEY, st);
  } catch (e) {}
}

// 过期清理：只保留近期有活动的记录
function prune(st, now) {
  const line = now - PRUNE_DAYS * DAY_MS;
  Object.keys(st.items).forEach(function (k) {
    const r = st.items[k] || {};
    const last = Math.max(Number(r.shownAt) || 0, Number(r.clickAt) || 0, Number(r.silentUntil) || 0);
    if (last && last < line) delete st.items[k];
  });
}

function record(st, id) {
  if (!st.items[id]) {
    st.items[id] = { shownAt: 0, shownDay: '', clickAt: 0, streak: 0, silentUntil: 0, clickedEver: 0 };
  }
  return st.items[id];
}

// 型号归一化：只去空白 + 转大写。与 utils/constants、services/stock 的口径一致。
function normModel(v) {
  return String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase();
}

function normList(arr) {
  const out = [];
  const seen = {};
  (Array.isArray(arr) ? arr : []).forEach(function (x) {
    const k = normModel(x);
    if (!k || seen[k]) return;
    seen[k] = 1;
    out.push(k);
  });
  return out;
}

// 人群是否命中。aud = 数组（多选，任一命中即弹）或老数据的单字符串。
// ctx = { isMember, certified, dealer, admin }
//   guest       未登录
//   member      已登录（不论是否认证）
//   uncertified 未认证（访客 + 已登录但无成本价权限）← 「已认证工程商不再弹」用这个
//   certified   已认证（有成本价权限：工程商 / 经销商 / 管理员）
//   dealer      经销商
//   admin       管理员
// 🚨 空数组 / 含 'all' = 所有人。'all' 与其他档位互斥：勾了「所有人」其他勾选无意义，
//    归一化在保存端（popupMeta）和编辑页都做，这里只做宽松兼容。
function audienceOk(aud, ctx) {
  const c = ctx || {};
  const list = (Array.isArray(aud) ? aud : [aud]).filter(Boolean);
  if (!list.length || list.indexOf('all') >= 0) return true;
  for (let i = 0; i < list.length; i++) {
    switch (list[i]) {
      case 'guest': if (!c.isMember) return true; break;
      case 'member': if (c.isMember) return true; break;
      case 'uncertified': if (!c.certified) return true; break;
      case 'certified': if (c.certified) return true; break;
      case 'dealer': if (c.dealer) return true; break;
      case 'admin': if (c.admin) return true; break;
    }
  }
  return false;
}

// 展示哪些块。三个开关全关 = 纯图片广告（只有右上角 ✕ 能关）。
// 老数据没有这三个字段 → 一律视为显示，避免升级后文字突然消失。
function displayOf(item) {
  const it = item || {};
  const text = it.showText !== false;
  const btn = it.showBtn !== false;
  const sub = it.showSub !== false;
  return { text: text, btn: btn, sub: sub, bare: !text && !btn && !sub };
}

// ── 单个弹窗是否可弹 ──────────────────────────────────────
// 返回 '' = 可弹；否则返回不可弹的原因（便于管理端自检 / 排查「为什么没弹」）
//   ctx          身份上下文（见 audienceOk）
//   bypassDaily  管理员验收：跳过「每日 1 次 / 今天已弹 / 刚点过」
//   bypassRules  管理员验收：跳过人群与行为条件（否则管理员已认证，永远看不到「未认证」弹窗）
//                ⚠️ 时间窗与静默期**永不跳过** —— 验收要看到的就是真实用户看到的样子
function blockReason(item, st, now, ctx, bypassDaily, bypassRules) {
  if (!item || !item.enabled) return 'off';
  if (!item.image) return 'noimage';

  // 不再要求必须有跳转目标：本站允许「纯图片广告」（只曝光、点图关闭）。
  // 一条没有任何文字、也没有目标的弹窗，就是一张海报 —— 运营的合法用法。
  const a = item.action || {};
  if (a.type && a.type !== 'page') return 'badtype';
  // 目标是商品详情却没带商品 id：点了必定进「商品不存在」。
  // 这不是「少配了一个可选字段」，而是一条会明确伤人的死链，宁可不弹。
  if (String(a.target || '') === PRODUCT_DETAIL_PATH && !String(a.productId == null ? '' : a.productId).trim()) {
    return 'noproduct';
  }

  if (item.startAt && now < Number(item.startAt)) return 'notstarted';
  if (item.endAt && now > Number(item.endAt)) return 'expired';

  if (!bypassRules) {
    if (!audienceOk(item.audience || 'all', ctx)) return 'audience';

    // 活动型号：买过就不弹。ctx.boughtModels 是归一化后的命中列表，
    // 未查过（undefined / 空）表示这次没有任何「买过型号」条件成立，直接跳过判断。
    const bm = normList(item.boughtModels);
    if (bm.length && ctx && Array.isArray(ctx.boughtModels) && ctx.boughtModels.length) {
      const owned = {};
      ctx.boughtModels.forEach(function (m) { const k = normModel(m); if (k) owned[k] = 1; });
      for (let i = 0; i < bm.length; i++) {
        if (owned[bm[i]]) return 'bought';
      }
    }
  }

  const r = st.items[item.id];
  if (r) {
    // 「静默期」是用户明确表达过的意愿（今天别再提示 / 连关 3 次），
    // 管理员也不能绕过 —— 否则验收时看到的不是真实用户看到的样子。
    if (r.silentUntil && now < Number(r.silentUntil)) return 'silent';
    // 点过就永久退场：目标明确的弹窗（去认证 / 去买这个活动型号）一旦点过，
    // 再弹就只剩打扰。与「点击后 7 天静默」的区别是**永不回来**，必须由运营显式勾选。
    if (item.stopAfterClick && r.clickedEver) return 'done';
    if (bypassDaily) return '';
    if (r.shownDay === dayKey(now)) return 'shownToday';
    if (r.clickAt && (now - Number(r.clickAt)) < CLICK_QUIET_DAYS * DAY_MS) return 'clicked';
  }
  return '';
}

// ── 全局每天 1 次 ────────────────────────────────────────
function globalBlocked(st, now) {
  return st.lastAnyDay === dayKey(now);
}

// 选出一个该弹的弹窗；没有则返回 null。
// opts = { now, isMember, ctx, bypassDaily, bypassRules }
//   isMember     页面按登录态传入（访客 = 未登录/未建档），内部会合并进 ctx
//   ctx          { certified, dealer, boughtModels } —— 身份与行为条件
//   bypassDaily  管理员验收用：跳过「每日 1 次 / 今天已弹 / 刚点过」，但**不跳过**静默期
//   bypassRules  管理员验收用：跳过人群与「买过型号」条件（不跳时间窗）
function decide(items, opts) {
  const o = opts || {};
  const now = Number(o.now) || Date.now();
  const ctx = Object.assign({}, o.ctx || {});
  ctx.isMember = (o.isMember != null) ? !!o.isMember : !!ctx.isMember;
  const bypassDaily = !!o.bypassDaily;
  const bypassRules = !!o.bypassRules;
  const st = loadState();

  if (!bypassDaily && globalBlocked(st, now)) return null;

  const list = (Array.isArray(items) ? items : []).filter(function (it) {
    return it && it.id && it.image;
  }).map(function (it, i) {
    return { it: it, i: i };
  });

  // 排队：优先级大→小；同优先级按配置顺序（保持管理端看到的次序，避免随机跳动）
  list.sort(function (x, y) {
    const px = Number(x.it.priority) || 0;
    const py = Number(y.it.priority) || 0;
    if (px !== py) return py - px;
    return x.i - y.i;
  });

  for (let k = 0; k < list.length; k++) {
    const it = list[k].it;
    if (!blockReason(it, st, now, ctx, bypassDaily, bypassRules)) return it;
  }
  return null;
}

// 配置里是否声明了「需要查订单」的条件（页面据此决定要不要发那一次请求）
function needsBoughtCheck(items) {
  return (Array.isArray(items) ? items : []).some(function (it) {
    return it && it.enabled !== false && normList(it.boughtModels).length > 0;
  });
}

// 汇总所有弹窗声明过的型号（归一化去重），作为一次查询的入参
function collectBoughtModels(items) {
  let all = [];
  (Array.isArray(items) ? items : []).forEach(function (it) {
    if (it && it.enabled !== false) all = all.concat(normList(it.boughtModels));
  });
  return normList(all);
}

// ── 事件记账 ─────────────────────────────────────────────
// 展示了：既记单条，也记全局（全局这条才是「每天最多 1 次」的依据）
function markShown(item, now) {
  const t = Number(now) || Date.now();
  const st = loadState();
  const r = record(st, item.id);
  r.shownAt = t;
  r.shownDay = dayKey(t);
  st.lastAnyDay = dayKey(t);
  prune(st, t);
  saveState(st);
}

// 点「今天不再提示」：当天 + 之后都不再打扰（到次日 0 点）
function markSkipToday(item, now) {
  const t = Number(now) || Date.now();
  const st = loadState();
  const r = record(st, item.id);
  r.silentUntil = Math.max(Number(r.silentUntil) || 0, nextDayStart(t));
  r.streak = 0;
  prune(st, t);
  saveState(st);
}

// 关闭（✕ / 点遮罩）：累计「看到就关」次数，连 3 次静默 7 天。
// 🚨 这是保护用户的核心 —— 一个每次进首页都弹、每次都被关的弹窗，
//    会实打实把日活打掉一截，必须在它变成习惯之前自己退场。
function markClose(item, now) {
  const t = Number(now) || Date.now();
  const st = loadState();
  const r = record(st, item.id);
  r.streak = (Number(r.streak) || 0) + 1;
  if (r.streak >= CLOSE_STREAK_LIMIT) {
    r.silentUntil = t + SILENT_AFTER_CLOSE_DAYS * DAY_MS;
    r.streak = 0;
  }
  prune(st, t);
  saveState(st);
}

// 点击（转化）：清掉连关计数，并在 CLICK_QUIET_DAYS 天内不再弹同一条。
// clickedEver 是**永久**标记，只有运营勾了 stopAfterClick 才会被读 —— 两者不能合成一个字段：
// 「7 天静默」是可恢复的，勾了「点过即退场」才是不可恢复，混用会让运营误判。
function markClick(item, now) {
  const t = Number(now) || Date.now();
  const st = loadState();
  const r = record(st, item.id);
  r.clickAt = t;
  r.clickedEver = 1;
  r.streak = 0;
  prune(st, t);
  saveState(st);
}

// 图片展示高度（rpx）：卡片定宽 622rpx，按原图比例算高，
// 夹在 [320, maxH] 之间 —— 太矮文字挤不下，太高卡片溢出一屏。
// 缺宽高（老数据 / getImageInfo 失败）按 3:4 兜底。
// maxH 默认 780（有文字时要给文案留地方）；纯图片广告可传更大，避免海报被裁。
function imageHeight(w, h, maxH) {
  const W = 622;
  const cap = Number(maxH) > 0 ? Number(maxH) : 780;
  const iw = Number(w) || 0;
  const ih = Number(h) || 0;
  let hh = (iw > 0 && ih > 0) ? Math.round(W * ih / iw) : Math.round(W * 4 / 3);
  if (hh < 320) hh = 320;
  if (hh > cap) hh = cap;
  return hh;
}

module.exports = {
  STATE_KEY,
  PRODUCT_DETAIL_PATH,
  actionUrl,
  dayKey,
  loadState,
  normModel,
  normList,
  audienceOk,
  displayOf,
  blockReason,
  decide,
  needsBoughtCheck,
  collectBoughtModels,
  markShown,
  markSkipToday,
  markClose,
  markClick,
  imageHeight
};
