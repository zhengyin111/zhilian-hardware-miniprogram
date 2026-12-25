// v1.8.39：本地历史配单（ai.chatConvs）长期留存 + 设置页按时间清理。
//   · 本地默认不再截断（原来 saveConvs 每次 slice(-30) → 第 31 条起被丢）；
//   · 云端多端拉取 / 推送仍只保留最近 30 条（CONV_CLOUD_MAX），本地不受此限制；
//   · 这里只提供「统计 + 按时间清理」的纯函数，设置页调用；受总开关「自动学习」无关，纯本地操作。
const CONV_KEY = 'ai.chatConvs';
const CLEAN_OPTS = [
  { days: 10, label: '10 天以前' },
  { days: 30, label: '30 天以前' },
  { days: 60, label: '60 天以前' },
  { days: 90, label: '90 天以前' },
  { days: 180, label: '180 天以前' },
  { days: 365, label: '一年以前' }
];

// 读取全部会话（{ list, cur }）；坏数据 → 空
function readAll() {
  try {
    const raw = wx.getStorageSync(CONV_KEY);
    if (!raw) return { list: [], cur: '' };
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (o && Array.isArray(o.list)) return { list: o.list, cur: o.cur || '' };
  } catch (e) {}
  return { list: [], cur: '' };
}

// 会话时间：优先 time 字段；没有则退回最后一条消息的 ts
function convTime(c) {
  if (!c) return 0;
  const t = Number(c.time) || 0;
  if (t) return t;
  try {
    const msgs = Array.isArray(c.msgs) ? c.msgs : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      const mt = Number(m && (m.ts || m.time)) || 0;
      if (mt) return mt;
    }
  } catch (e) {}
  return 0;
}

// 进入设置页时展示：本地历史条数 + 各档位可清理条数（按「早于 N 天前」）
function calcCleanStats(nowMs) {
  const now = Number(nowMs) || Date.now();
  const { list } = readAll();
  const opts = CLEAN_OPTS.map(function (o) {
    const cutoff = now - o.days * 86400000;
    let hit = 0;
    list.forEach(function (c) { const t = convTime(c); if (t > 0 && t < cutoff) hit++; });
    return { days: o.days, label: o.label, total: list.length, count: hit };
  });
  return { total: list.length, opts: opts };
}

// 清理：删除 session.time 早于 N 天前的会话；返回 { removed, remain }。
//   当前正在看的会话（cur）即使超期也保留（不打断），其余所有超期记录删除。
function cleanBeforeDays(days, nowMs) {
  const d = Number(days) || 0;
  if (d <= 0) return { removed: 0, remain: 0 };
  const now = Number(nowMs) || Date.now();
  const cutoff = now - d * 86400000;
  const all = readAll();
  const removedIds = [];
  const keep = [];
  all.list.forEach(function (c) {
    if (!c) return;
    const t = convTime(c);
    if (t > 0 && t < cutoff && c.id !== all.cur) removedIds.push(c.id);
    else keep.push(c);
  });
  try { wx.setStorageSync(CONV_KEY, JSON.stringify({ cur: all.cur || '', list: keep })); } catch (e) {}
  return { removed: removedIds.length, remain: keep.length, removedIds: removedIds };
}

module.exports = { CONV_KEY: CONV_KEY, CLEAN_OPTS: CLEAN_OPTS, readAll: readAll, convTime: convTime, calcCleanStats: calcCleanStats, cleanBeforeDays: cleanBeforeDays };
