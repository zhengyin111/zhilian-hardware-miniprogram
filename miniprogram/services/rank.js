// services/rank.js
// 首页「常搜 / 常用」排序的数据层（v1.3.53）。
//
// 设计要点：
//  · **本地聚合后再上报**：用户连续搜 5 个词会产生几十次命中，绝不能一次命中一次云调用。
//    这里先累加到内存，攒够一批或超过 20 秒再发一次（分片 30 个，云函数单次上限）。
//  · **上报永不阻塞界面**：失败只记日志，不弹 toast、不 reject。热度是辅助数据，
//    拿不到时首页照常用默认排序，不该让用户看到一个报错。
//  · **本地缓存榜单**：榜单变化很慢（按天级），缓存 10 分钟即可，
//    避免每次进首页都多一个云往返。
//  · **隐私**：search 的入参只有商品 id，用户搜的关键词不出小程序、也不落云端。
const { callFunction } = require('../utils/cloud');

const CACHE_KEY = 'productRankCacheV1';
const CACHE_TTL = 30 * 60 * 1000;   // 榜单缓存 30 分钟（v1.8.155：10→30，热度按天级变化）
const FLUSH_INTERVAL = 60000;        // 上报节流：60 秒或攒够一批就发（v1.8.155：20→60，合并零散上报）
const FLUSH_SIZE = 30;               // 与云函数 MAX_REPORT 对齐
const REPORT_MAX = 30;

// 内存态
let pending = {};        // pid → { search, used }（待上报）
let lastFlush = 0;
let flushTimer = null;
let cache = { ts: 0, list: {} };
let sending = false;
// 全局排序口径（管理员设置，所有人一致）。v1.3.55 起排序**不是个人偏好**，
// 是老板对货架的决定，所以只存一份云端全局值，本地只做短缓存防止闪一下。
let sortCache = { ts: 0, by: '' };

// 口径白名单：与云端 SORT_MODES 保持一致。非法值一律回 default，
// 绝不让一个拼错的值让全站货架排不出东西。
const SORT_MODES = ['default', 'search', 'used', 'stock'];
const SORT_CACHE_TTL = 30 * 60 * 1000;   // v1.8.155：5→30 分钟（全局排序口径极少变）

function normSortBy(x) {
  const v = String((x == null ? '' : x)).trim();
  return SORT_MODES.indexOf(v) >= 0 ? v : 'default';
}

// 取全局排序口径。带 5 分钟短缓存：排序规则不是高频变的东西，
// 但也不能缓存到天级 —— 管理员改完口径后，其他用户 5 分钟内必须看到。
async function getSortBy(force) {
  if (!force && sortCache.by && Date.now() - sortCache.ts < SORT_CACHE_TTL) {
    return sortCache.by;
  }
  try {
    const res = await callFunction('productRank', { action: 'sort' });
    const by = normSortBy(res && res.by);
    sortCache = { ts: Date.now(), by: by };
    return by;
  } catch (e) {
    // 取不到就用上次记住的口径（冷启动时是 default = 置顶排序 = 现状）。
    // 静默降级是刻意的：排序口径挂了不该让用户看到一个报错。
    return sortCache.by || 'default';
  }
}

// 管理员设置全局排序口径。失败必须如实抛给调用方 ——
// 这里绝不能「假装成功」，否则管理员以为全站已生效、实际只有他自己变���。
async function setSortBy(by) {
  const want = normSortBy(by);
  const res = await callFunction('productRank', { action: 'setSort', by: want });
  if (!res || res.success === false) {
    throw new Error((res && res.errMsg) || '保存失败');
  }
  const back = normSortBy(res.by);
  sortCache = { ts: Date.now(), by: back };
  return back;
}

// 读取榜单（带缓存）。返回 { [pid]: { search, used } }，永远是对象。
async function getRank(force) {
  if (!force && cache.list && Object.keys(cache.list).length && Date.now() - cache.ts < CACHE_TTL) {
    return cache.list;
  }
  // 冷启动先给上次的旧榜单（0 等待），后台再回源
  if (!force && (!cache.list || !Object.keys(cache.list).length)) {
    const disk = readDisk();
    if (disk) {
      cache = { ts: Date.now(), list: disk };
      fetchRank().then(function (fresh) {
        // 回源成功且数据确实变了，通知排序层重算
        if (fresh && listeners.length) notify();
      });
      return disk;
    }
  }
  const fresh = await fetchRank();
  return fresh;
}

async function fetchRank() {
  try {
    const res = await callFunction('productRank', { action: 'get' });
    if (!res || res.success === false || !res.list) {
      // 拿不到就用缓存顶上，绝不抛错：热度不可用 ≠ 首页不可用
      return cache.list || {};
    }
    cache = { ts: Date.now(), list: res.list || {} };
    writeDisk(res.list || {});
    return cache.list;
  } catch (e) {
    return cache.list || {};
  }
}

const listeners = [];
function subscribe(fn) {
  listeners.push(fn);
  return function () {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}
function notify() {
  listeners.forEach(function (fn) { try { fn(cache.list); } catch (e) { /* 页面已卸载 */ } });
}

function readDisk() {
  try {
    const d = wx.getStorageSync(CACHE_KEY);
    if (d && d.list && typeof d.list === 'object') return d.list;
  } catch (e) { /* 忽略 */ }
  return null;
}
function writeDisk(list) {
  try {
    // 榜单最多 120 条，很小；超限说明数据结构异常，直接不写
    if (Object.keys(list).length > 500) return;
    wx.setStorageSync(CACHE_KEY, { ts: Date.now(), list: list });
  } catch (e) { /* 忽略 */ }
}

// ── 上报 ──
// mark(pids, kind)：kind = 'search' | 'used'。传字符串会自动去重。
function mark(pids, kind) {
  if (kind !== 'search' && kind !== 'used') return;
  const arr = Array.isArray(pids) ? pids : [pids];
  let touched = 0;
  arr.forEach(function (id) {
    const k = String(id == null ? '' : id).trim();
    if (!k) return;
    const cur = pending[k] || (pending[k] = { search: 0, used: 0 });
    cur[kind] += 1;
    touched++;
  });
  if (!touched) return;
  // 攒够了立刻发，否则挂个定时器等下一批
  if (touched >= FLUSH_SIZE) { flush(); return; }
  scheduleFlush();
}

function scheduleFlush() {
  if (flushTimer) return;
  const wait = Math.max(0, FLUSH_INTERVAL - (Date.now() - lastFlush));
  flushTimer = setTimeout(function () {
    flushTimer = null;
    flush();
  }, wait);
}

// 把待上报队列切成 ≤30 的片，逐片发送。
// 不并发：云函数并发调用会互相排队，反而更容易撞 3 秒上限；顺序发更稳。
async function flush() {
  if (sending) return;
  const ids = Object.keys(pending);
  if (!ids.length) return;
  sending = true;
  lastFlush = Date.now();
  try {
    for (let i = 0; i < ids.length; i += REPORT_MAX) {
      const chunk = ids.slice(i, i + REPORT_MAX);
      const items = chunk.map(function (k) {
        const v = pending[k] || {};
        return { pid: k, search: v.search || 0, used: v.used || 0 };
      });
      // 先清掉本次要发的计数，避免发送途中再次 mark 导致计数被覆盖丢失
      chunk.forEach(function (k) { delete pending[k]; });
      try {
        await callFunction('productRank', { action: 'report', items: items });
      } catch (e) {
        // 失败就并回 pending 等下次一起发：热度允许最终一致，绝不丢计数
        items.forEach(function (it) {
          const cur = pending[it.pid] || (pending[it.pid] = { search: 0, used: 0 });
          cur.search += it.search || 0;
          cur.used += it.used || 0;
        });
      }
    }
    // 上报成功不必立刻回读榜单（用户当下看不到变化），留到下次进首页取
  } finally {
    sending = false;
  }
}

// 页面隐藏 / 卸载时冲一次：用户可能搜完就退出，不冲就丢掉这一批。
function flushNow() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  return flush();
}

// 本地立刻把计数加到内存榜单上：用户加购后若手动切到「常用」排序，
// 按当前 cache 重排时能看到刚加的商品已在前面（列表重排本身由 setData sortBy 触发，
// 不 here 通知）。
// 🚨 关键：加购 **不再 notify()**。否则每次点 + 都会触发首页订阅回调实时重排，
//   加购商品被顶到列表最前，用户得滚回顶部才能改数量（反人类）。
//   「常用优先」的陈列效果仍保留，只是延迟到下次进页面 / 切分类 / 下拉刷新
//   （由 getRank 拉回最新热度时 line 83 的 notify 触发）才按最新热度生效。
function bumpLocal(pids, kind) {
  const arr = Array.isArray(pids) ? pids : [pids];
  arr.forEach(function (id) {
    const k = String(id == null ? '' : id).trim();
    if (!k) return;
    const cur = cache.list[k] || (cache.list[k] = { search: 0, used: 0 });
    cur[kind] = (Number(cur[kind]) || 0) + 1;
  });
}

function getLocal() { return cache.list || {}; }

module.exports = {
  getRank,
  getLocal,
  subscribe,
  mark,
  bumpLocal,
  flushNow,
  SORT_MODES: SORT_MODES,
  normSortBy: normSortBy,
  getSortBy: getSortBy,
  setSortBy: setSortBy
};