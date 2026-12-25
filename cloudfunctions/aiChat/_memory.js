// cloudfunctions/aiChat/_memory.js —— v1.8.43 长期记忆体 / 短期记忆体
//
// 目标：让 AI 自动判断「哪些信息值得长期记住、哪些只是本轮/短期上下文」，
//   并在下一轮自动联想上下文，不需要用户每句话都说清楚「我之前说过……」「这是酒店项目」。
//
// 两类记忆（都是纯数据 + 纯函数，云函数里只负责读写 db）：
//   · 短期记忆（short-term）：一次对话里的上下文，存在会话的 aiMemoryShort 里（按 openid + session 维度，
//     由客户端 payload.sessionId 或 conversationId 传入；没有就按天滚动）。它保存：
//       - 本轮已确认的「项目画像片段」（品牌、场景、楼层、房间数、预算、已选型号、已定数量）
//       - 最近几轮的「主题 / 关注点」摘要
//     有效期 24 小时；下一轮开局自动注入，解决「用户只说了『把会议室换成吸顶』也要能联想到酒店」。
//   · 长期记忆（long-term）：跨会话仍然有效的「事实/偏好」（例：这个客户固定用锐捷；预算按工程商价；
//     公司客户名；常配的型号组合）。AI 从每轮对话里自动抽取候选，写入 aiMemoryLong（状态 pending），
//     管理员在「AI 知识库 → 自动学习 → 记忆」里「采用 → 永久生效 / 丢弃」；采用后每次配单都会注入。
//
// 自动分析（autoClassifyMemory）—— 纯规则，不依赖模型额外调用（省耗时也省 token）：
//   · 句子含「项目/场景/楼层/间/会议/客房/大厅」→ 短期（项目上下文）
//   · 句子含「以后/以后都/每次/固定/默认/一直/我们公司/我们客户/这个客户/按…价/统一」→ 长期（偏好/事实）
//   · 句子含数量/型号 → 短期（本轮清单上下文）
//   · 其它不记（噪声）
// 每条候选带 kind、text、why（为什么判断为长期/短期）、ttl（短期有效期）。
//
// 本文件不放 db 逻辑，方便单测（aiChat/index.js 通过 require('./_memory') 调用）。

const LONG_MAX = 60;          // 长期记忆上限（每人）
const SHORT_TTL_MS = 24 * 3600 * 1000;   // 短期记忆有效期 24h
const SHORT_MAX = 12;         // 短期条目上限

// 长期信号词（出现即倾向「长期」）
const LONG_RE = /(以后|以后都|今后|每次|一律|固定|默认|一直|统一|永远|长期|我们公司|本公司|我们客户|这个客户|该客户|老客户|常配|常用|只认|只用|只买|首选|指定品牌|统一用|老规矩|规矩)/;
// 短期信号词（本轮上下文）
const SHORT_RE = /(这个项目|本项目|这次|本轮|这单|本单|这次配单|现场|楼层|层楼|\d+\s*(间|楼|台|个|套|米|层|W|口|路)|会议室?|客房?|大厅|前台|机房|酒店|学校|医院|办公|园区|工地|仓库|预算|型号|型号是|数量)/;

// 从一句话里抽「项目画像片段」（短期）：场景/数量/品牌/型号
function extractShortFacets(text) {
  const s = String(text || '');
  const out = {};
  // 场景
  const sc = [];
  const scenes = [['酒店', /酒店|宾馆|旅馆|民宿/], ['学校', /学校|校园|教学楼|宿舍/], ['医院', /医院|病房/], ['办公', /办公|写字楼|公司办公|园区/], ['工厂', /工厂|厂房|车间/], ['仓库', /仓库|库房/], ['工地', /工地|施工现场/]];
  scenes.forEach(function (p) { if (p[1].test(s)) sc.push(p[0]); });
  if (sc.length) out.scenes = sc;
  // 房间数 / 层数
  const mRoom = s.match(/(\d{1,5})\s*(间|个房间|个客房|间房)/);
  if (mRoom) out.rooms = Number(mRoom[1]);
  const mFloor = s.match(/(\d{1,3})\s*(层|楼)/);
  if (mFloor) out.floors = Number(mFloor[1]);
  // 空间（大厅/会议室/客房/前台/机房/走廊）
  const spaces = [];
  [['大厅', /大厅|大堂/], ['会议室', /会议室/], ['客房', /客房|房间/], ['前台', /前台/], ['机房', /机房|核心机房/], ['走廊', /走廊|过道/]].forEach(function (p) { if (p[1].test(s)) spaces.push(p[0]); });
  if (spaces.length) out.spaces = spaces;
  // 品牌（常见品牌或「锐捷/华为/华三/中兴」）
  const brands = [];
  [['锐捷', /锐捷|ruijie/i], ['华为', /华为|huawei/i], ['华三', /华三|H3C/i], ['中兴', /中兴|ZTE/i], ['海康', /海康|hikvision/i], ['大华', /大华|dahua/i], ['TP-LINK', /tp-?link/i], ['腾达', /腾达|tenda/i]].forEach(function (p) { if (p[1].test(s)) brands.push(p[0]); });
  if (brands.length) out.brands = brands;
  // 型号（字母数字混排）
  const models = (s.match(/[A-Za-z][A-Za-z0-9._-]{2,24}/g) || []).filter(function (t) { return /[0-9]/.test(t); }).map(function (t) { return t.toUpperCase(); });
  if (models.length) out.models = models.slice(0, 8);
  // 预算
  const mBudget = s.match(/(?:预算|总共|总额|报价)[^\d]{0,6}(\d+(?:\.\d+)?)\s*(万|元|块)?/);
  if (mBudget) out.budget = mBudget[1] + (mBudget[2] || '');
  return out;
}

// 从一句话里判断「是否值得长期记住」，并给出候选
//   返回 { long: [{kind,text}], short: [{kind,text}] }
function classifyMemory(text) {
  const s = String(text || '').trim();
  const out = { long: [], short: [] };
  if (!s || s.length < 4) return out;
  const isLong = LONG_RE.test(s);
  const isShort = SHORT_RE.test(s);
  if (isLong) {
    // 长期：把「以后/每次/固定/默认/统一」等词后面的核心内容保留
    const text2 = s.length > 160 ? s.slice(0, 160) : s;
    out.long.push({ kind: 'preference', text: text2 });
  }
  if (isShort) {
    const facets = extractShortFacets(s);
    const text2 = s.length > 160 ? s.slice(0, 160) : s;
    out.short.push({ kind: Object.keys(facets).length ? 'project' : 'context', text: text2, facets: facets });
  }
  return out;
}

// 合并短期记忆：新 facets 覆盖旧 facets（数组字段取并集去重），保留最近 max 条其它
function mergeShort(prev, incoming, nowMs) {
  const now = Number(nowMs) || Date.now();
  const base = (Array.isArray(prev) ? prev : []).filter(function (x) { return x && (now - (Number(x.at) || 0)) < SHORT_TTL_MS; });
  const out = base.slice();
  (Array.isArray(incoming) ? incoming : []).forEach(function (it) {
    if (!it || !it.text) return;
    // 同 text 去重：新覆盖旧
    for (let i = out.length - 1; i >= 0; i--) { if (out[i] && out[i].text === it.text) out.splice(i, 1); }
    out.push({ kind: it.kind || 'context', text: String(it.text).slice(0, 200), facets: it.facets || null, at: now });
  });
  // 合并聚合 facets（画像）—— 必须带上 prev.facets（上一版聚合），否则第二轮会把第一轮的画像覆盖掉
  let agg = {};
  if (prev && prev.facets && typeof prev.facets === 'object') agg = JSON.parse(JSON.stringify(prev.facets));
  base.concat(incoming || []).forEach(function (x) {
    const f = x && x.facets; if (!f) return;
    if (f.rooms) agg.rooms = f.rooms; if (f.floors) agg.floors = f.floors; if (f.budget) agg.budget = f.budget;
    if (f.scenes) agg.scenes = Array.from(new Set((agg.scenes || []).concat(f.scenes)));
    if (f.spaces) agg.spaces = Array.from(new Set((agg.spaces || []).concat(f.spaces)));
    if (f.brands) agg.brands = Array.from(new Set((agg.brands || []).concat(f.brands)));
    if (f.models) agg.models = Array.from(new Set((agg.models || []).concat(f.models))).slice(-12);
  });
  const res = { items: out.slice(-SHORT_MAX), facets: agg, updatedAt: now };
  return res;
}

// 把短期记忆渲染成「上下文联想」块（注入 system prompt）
function formatShortBlock(short) {
  if (!short) return '';
  const f = short.facets || {};
  const lines = [];
  if (f.scenes && f.scenes.length) lines.push('场景：' + f.scenes.join('、'));
  if (f.rooms) lines.push('房间数：' + f.rooms + ' 间' + (f.floors ? ('· ' + f.floors + ' 层') : ''));
  else if (f.floors) lines.push('层数：' + f.floors + ' 层');
  if (f.spaces && f.spaces.length) lines.push('涉及空间：' + f.spaces.join('、'));
  if (f.brands && f.brands.length) lines.push('品牌：' + f.brands.join('、'));
  if (f.models && f.models.length) lines.push('已提到型号：' + f.models.join('、'));
  if (f.budget) lines.push('预算：' + f.budget);
  const recent = (short.items || []).slice(-4).map(function (x) { return '- ' + String(x.text || '').slice(0, 80); });
  if (!lines.length && !recent.length) return '';
  return (lines.length ? ('【当前对话上下文 · 短期记忆（自动联想，不必复述给用户）】\n' + lines.join('\n')) : '') +
    (recent.length ? ('\n【最近几轮的说法】\n' + recent.join('\n')) : '');
}
function formatLongBlock(list) {
  const rows = (Array.isArray(list) ? list : []).filter(function (x) { return x && x.text; });
  if (!rows.length) return '';
  return '【长期记忆 · 已经确认的习惯/事实（每次回答按这个来，不用用户重复）】\n' + rows.map(function (x, i) { return (i + 1) + '. ' + String(x.text || '').slice(0, 160); }).join('\n');
}

// 长期记忆去重 key（同文本近似）
function longKey(text) {
  return String(text || '').replace(/[\s,，。；;:：、（）()\-_]/g, '').slice(0, 40).toLowerCase();
}
// 从历史对话里挑出最相关的短期上下文（联想）——按关键词重叠打分
function pickContext(history, message, max) {
  const h = Array.isArray(history) ? history.slice(-8) : [];
  if (!h.length) return [];
  const q = String(message || '').toLowerCase();
  const qC = (q.match(/[\u4e00-\u9fff]{2,}/g) || []).concat((q.match(/[A-Za-z][A-Za-z0-9._-]{2,}/g) || []));
  const scored = h.map(function (m, i) {
    const t = String((m && m.content) || '').toLowerCase();
    let sc = 0;
    qC.forEach(function (w) { if (w && t.indexOf(w) >= 0) sc += 1; });
    return { m: m, sc: sc, i: i };
  }).filter(function (x) { return x.m && x.sc > 0; }).sort(function (a, b) { return b.sc - a.sc || b.i - a.i; });
  return scored.slice(0, max || 2).map(function (x) { return x.m; });
}

// v1.8.48：短期记忆巩固 —— 同一会话里反复出现的场景/品牌/预算，提炼成一条长期记忆候选（pending 待审）
//   保守策略：只从「出现 ≥2 次」的画像事实里提，不凭单次信息臆造偏好。
function consolidateShort(short) {
  const out = [];
  const items = (short && Array.isArray(short.items)) ? short.items : [];
  const f = (short && short.facets) || {};
  if (items.length < 3) return out;
  const count = function (field, val) {
    let n = 0;
    items.forEach(function (x) {
      const ff = x && x.facets;
      if (!ff) return;
      const v = ff[field];
      if (Array.isArray(v) && v.indexOf(val) >= 0) n++;
      else if (!Array.isArray(v) && String(v) === String(val)) n++;
    });
    return n;
  };
  (f.scenes || []).forEach(function (s) { if (count('scenes', s) >= 2) out.push('常做「' + s + '」类项目'); });
  (f.brands || []).forEach(function (b) { if (count('brands', b) >= 2) out.push('常用品牌「' + b + '」'); });
  if (f.budget && count('budget', f.budget) >= 2) out.push('预算常按「' + f.budget + '」口径');
  return out.slice(0, 2).map(function (t) { return { kind: 'preference', text: t, why: 'AI 从本会话反复出现的项目画像中巩固' }; });
}

// v1.8.56：★ 会话折叠（上下文压缩）—— 多轮对话超出窗口时，把「较早的轮次」压成一段摘要，
//   而不是直接丢弃（原来 buildPrompt 只取 history.slice(-8)，第 9 轮之前全部丢，用户说「刚才那套」就断片）。
//   规则式摘要（不调模型，省时省钱、稳定）：
//     · 每家「产品 / 型号」出现过的：型号（含数量）→ 记住用户选了哪款
//     · 场景 / 品牌 / 预算 / 楼层 / 房间数 → 项目画像
//     · 用户说过的「改为/换成/换成 X」→ 记一条变更
//   返回 { summary: string, lines: number }；history 少于 12 条时返回空（还用不着压）。
const FOLD_TRIGGER = 12;   // 会话超过多少条消息开始折叠
const FOLD_KEEP_RECENT = 8;  // 最近 N 条原样保留（与 buildPrompt 的 slice(-8) 对齐）
function buildSessionDigest(history) {
  const h = Array.isArray(history) ? history : [];
  if (h.length < FOLD_TRIGGER) return { summary: '', lines: 0 };
  const old = h.slice(0, Math.max(0, h.length - FOLD_KEEP_RECENT));
  if (!old.length) return { summary: '', lines: 0 };
  const models = new Map();   // model -> { qty, brand }
  const changes = [];
  const seenFacets = {};
  old.forEach(function (m) {
    if (!m || !m.role) return;
    const c = String(m.content || '');
    if (m.role === 'assistant' && Array.isArray(m.items)) {
      m.items.forEach(function (it) {
        if (!it || !it.model) return;
        const k = String(it.model).toUpperCase();
        models.set(k, { model: it.model, qty: Number(it.qty) || 1, brand: it.brand || it.name || '' });
      });
    }
    // 「把 X 换成 Y / 改成 Y」这类变更句
    const chg = c.match(/(?:把|将)?\s*([^\s，。、]{2,16})\s*(?:换成|换为|改为|改成|替换成)\s*([^\s，。、]{2,16})/);
    if (chg) changes.push(chg[1] + '→' + chg[2]);
    // 画像提取（场景/品牌/房间数）
    const f = extractShortFacets(c);
    if (f.scenes) (f.scenes || []).forEach(function (x) { seenFacets['sc:' + x] = x; });
    if (f.brands) (f.brands || []).forEach(function (x) { seenFacets['br:' + x] = x; });
    if (f.rooms && !seenFacets.rooms) seenFacets.rooms = f.rooms;
    if (f.floors && !seenFacets.floors) seenFacets.floors = f.floors;
  });
  const lines = [];
  if (seenFacets.rooms || seenFacets.floors) {
    lines.push('需求规模：' + (seenFacets.rooms ? (seenFacets.rooms + ' 间') : '') + (seenFacets.floors ? (' ' + seenFacets.floors + ' 层') : ''));
  }
  const sc = Object.keys(seenFacets).filter(function (k) { return k.indexOf('sc:') === 0; }).map(function (k) { return seenFacets[k]; });
  if (sc.length) lines.push('场景：' + sc.join('、'));
  const br = Object.keys(seenFacets).filter(function (k) { return k.indexOf('br:') === 0; }).map(function (k) { return seenFacets[k]; });
  if (br.length) lines.push('品牌：' + br.join('、'));
  if (models.size) {
    const arr = Array.from(models.values());
    lines.push('前面几轮已经定下的型号（用户最新一轮可能还在用它们）：' + arr.slice(0, 12).map(function (x) { return x.model + ' × ' + x.qty; }).join('、'));
  }
  if (changes.length) lines.push('用户改过：' + Array.from(new Set(changes)).slice(0, 6).join('；'));
  if (!lines.length) return { summary: '', lines: 0 };
  return {
    summary: '【本会话较早轮次的折叠摘要 · 最新一轮优先看这里，再对照最近 8 条原文】\n' + lines.join('\n'),
    lines: lines.length
  };
}

// v1.8.58：★ 原文级「滚动折叠摘要」——用户要求「多轮次后还能记住原文原句」。
//   做法（与 v1.8.56 的结构化摘要不同）：把较早轮次的**用户原话逐条抄进去（保留原句）**，
//   助手回复只留首句结论 + 清单型号×数量（不抄全文，省 token）。
//   prompt 构建器另加「原文引用锚点」：每条折叠行带[轮次编号]，模型续问时可回溯并**直接引用原句**。
//   折叠摘要是「累积」的：每轮把 ①已有摘要 ②新折叠的原话行 合并，去重保序，上限 SESSION_FOLD_MAX 行。
const SESSION_FOLD_MAX = 40;   // 折叠区最多保留多少条原话行
const SESSION_FOLD_CHAR = 3200; // 折叠区总字符软上限（超出从最早的开始丢，保留最近的）
function foldHistory(history) {
  // 把 history 里较早的轮次折成「原文行」：user 的原话原样保留（截断到 160 字/行，不改写）；
  //   助手回复**不单独占行**（省折叠额度），而是作为「AI 回：」附在它前面那条用户原话所在行的末尾；
  //   这样 40 行额度能装下更多轮用户原话，且原句一字不改。
  const h = Array.isArray(history) ? history : [];
  const out = [];
  for (let i = 0; i < h.length; i++) {
    const m = h[i];
    if (!m || !m.role) continue;
    const raw = String(m.content || '').replace(/\s+/g, ' ').trim();
    if (!raw && !(Array.isArray(m.items) && m.items.length)) continue;
    if (m.role === 'user') {
      out.push({ role: 'user', text: raw.slice(0, 160) });
    } else if (m.role === 'assistant') {
      const items = Array.isArray(m.items) && m.items.length
        ? m.items.slice(0, 6).map(function (it) { return (it && it.model ? String(it.model) : '') + (it && it.qty ? ('×' + it.qty) : ''); }).filter(Boolean).join('、')
        : '';
      const head = raw ? raw.split(/[。\n]/)[0].slice(0, 60) : '';
      const brief = (head || items ? (head || '') + (items ? (head ? '（' : '清单：') + items + '）' : '') : '').slice(0, 120);
      if (!brief) continue;
      // 附到上一条用户原话的末尾（同一行）；没有上一条才单起一行
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.text.indexOf('｜AI回：') < 0) last.text = (last.text + '｜AI回：' + brief).slice(0, 260);
      else out.push({ role: 'assistant', text: 'AI回：' + brief });
    }
  }
  return out;
}
function mergeFold(prevFold, newLines) {
  const base = Array.isArray(prevFold) ? prevFold.slice() : [];
  (Array.isArray(newLines) ? newLines : []).forEach(function (x) {
    if (!x || !x.text) return;
    for (let i = base.length - 1; i >= 0; i--) { if (base[i] && base[i].text === x.text && base[i].role === x.role) base.splice(i, 1); }
    base.push({ role: x.role, text: String(x.text).slice(0, 160) });
  });
  let cut = base.slice(-SESSION_FOLD_MAX);
  // 字符软上限：从最早的开始丢
  let total = cut.reduce(function (n, x) { return n + (x.text || '').length + 4; }, 0);
  while (cut.length > 4 && total > SESSION_FOLD_CHAR) { const d = cut.shift(); total -= ((d && d.text) || '').length + 4; }
  return cut;
}
function formatFoldBlock(fold) {
  const rows = Array.isArray(fold) ? fold.filter(function (x) { return x && x.text; }) : [];
  if (!rows.length) return '';
  const lines = rows.map(function (x, i) { return '[' + (i + 1) + '] ' + (x.role === 'assistant' ? 'AI：' : '用户：') + x.text; });
  return '【会话折叠 · 较早轮次的原文摘录（保留用户原话，续问时可引用原句）】\n' + lines.join('\n') +
    '\n（上面每条的内容是用户自己说过的原话，用户问「我刚才说过什么」「按我最开始说的那个来」时，直接引用原文回答，不要改写意思。）';
}

module.exports = {
  LONG_MAX: LONG_MAX, SHORT_TTL_MS: SHORT_TTL_MS, SHORT_MAX: SHORT_MAX,
  classifyMemory: classifyMemory, extractShortFacets: extractShortFacets,
  mergeShort: mergeShort, formatShortBlock: formatShortBlock, formatLongBlock: formatLongBlock,
  longKey: longKey, pickContext: pickContext, consolidateShort: consolidateShort,
  buildSessionDigest: buildSessionDigest, FOLD_TRIGGER: FOLD_TRIGGER, FOLD_KEEP_RECENT: FOLD_KEEP_RECENT,
  foldHistory: foldHistory, mergeFold: mergeFold, formatFoldBlock: formatFoldBlock,
  SESSION_FOLD_MAX: SESSION_FOLD_MAX, SESSION_FOLD_CHAR: SESSION_FOLD_CHAR
};
