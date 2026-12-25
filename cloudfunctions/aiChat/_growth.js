// cloudfunctions/aiConfig/_growth.js —— v1.8.48 AI 成长闭环纯函数（无 db / wx 依赖，可单测）
//
// 汇总「反馈归因 / 知识冲突检测 / 记忆相关性与矛盾 / 评测校验」四类纯逻辑。
// aiChat 与 aiConfig 两个云函数目录各放一份（云函数不能跨目录 require）。

// ── 稳定短哈希 ───────────────────────────────────────────────
function simpleHash(s) {
  const str = String(s == null ? '' : s);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

function normText(s) {
  return String(s || '').replace(/[\s,，。；;:：、（）()【】\[\]"'`~!！?？\-_/\\]/g, '').toLowerCase();
}
function bigrams(s) {
  const t = normText(s);
  const out = [];
  for (let i = 0; i + 1 < t.length; i++) out.push(t.slice(i, i + 2));
  return out;
}
function textSim(a, b) {
  const x = bigrams(a), y = bigrams(b);
  if (!x.length || !y.length) return 0;
  const setY = {};
  y.forEach(function (g) { setY[g] = 1; });
  let hit = 0;
  x.forEach(function (g) { if (setY[g]) hit++; });
  return (2 * hit) / (x.length + y.length);
}

// ── 1) 负反馈自动归因 ──────────────────────────────────────────
// 从「任务快照 + 用户评语」定位最可能的责任对象，产出待超管确认的归因候选（不自动改库）
function attributeFailure(c) {
  const d = c || {};
  const out = [];
  const comment = String(d.comment || '');
  const question = String(d.question || '');
  const blob = comment + ' ' + question;
  const skills = Array.isArray(d.skillsUsed) ? d.skillsUsed : [];
  const kb = Array.isArray(d.kbSources) ? d.kbSources : [];
  const items = Array.isArray(d.items) ? d.items : [];
  const sel = skills.filter(function (x) { return x && x.mode === 'selected'; });
  if (sel.length && /技能|表格|阶段|报告|偏离表|不符合|格式|确认门|页数/.test(blob)) {
    sel.slice(0, 2).forEach(function (s) {
      out.push({ type: 'skill', target: String(s.name || s.id || ''), why: '本次已注入该技能，反馈指向技能产物或执行阶段', suggest: '核对技能阶段契约、必产表格与确认门设置' });
    });
  }
  if (kb.length && /参数|知识|不对|错了|不符|编造|过时|错误/.test(blob)) {
    kb.slice(0, 2).forEach(function (k) {
      out.push({ type: 'kb', target: String(k.title || k.id || ''), why: '本次回答引用了该知识条目', suggest: '核对该条目时效、适用范围与冲突项' });
    });
  }
  if (/数量|配套|同数量|品牌|品类|顶替|换成|不该|重复|漏|少配|多配/.test(blob)) {
    out.push({ type: 'rule', target: '配单规则库 / 已采用沉淀', why: '反馈指向选型、品牌或数量口径', suggest: '核对本次命中的规则与训练沉淀是否互相冲突' });
  }
  if (!out.length && (d.routeKind === 'quote' || items.length)) {
    out.push({ type: 'model', target: String(d.model || '当前模型'), why: '未能定位到具体知识/技能条目，可能为推理或提示词问题', suggest: '纳入评测集回放定位具体环节' });
  }
  return out.slice(0, 3);
}

// ── 2) 知识 / 规则冲突与重复检测 ────────────────────────────────
const OPPOSITES = [
  ['必须', '不要'], ['必须', '禁止'], ['只用', '禁止'], ['只能', '不能'],
  ['同一数量', '不同数量'], ['数量一致', '数量不一致'], ['优先', '不优先'],
  ['面板ap', '吸顶ap'], ['面板ap', '壁挂ap'], ['吸顶ap', '壁挂ap'],
  ['面板AP', '吸顶AP'], ['报价', '不报价']
];
// newDoc: { title, content, intentKey?, priority? }; list: 既有条目数组
function detectConflicts(newDoc, list, kind) {
  const out = [];
  const n = newDoc || {};
  const a = String(n.title || '') + '\n' + String(n.content || '');
  const an = normText(a);
  (Array.isArray(list) ? list : []).forEach(function (r) {
    if (!r) return;
    const b = String(r.title || '') + '\n' + String(r.content || r.principle || '');
    const bn = normText(b);
    if (!bn) return;
    if (n.intentKey && r.intentKey && String(n.intentKey) === String(r.intentKey)) {
      out.push({ type: 'duplicate', id: r._id || r.id || '', title: r.title || '', detail: '去重键 intentKey 相同' });
      return;
    }
    if (an === bn) {
      out.push({ type: 'duplicate', id: r._id || r.id || '', title: r.title || '', detail: '正文与既有条目完全一致' });
      return;
    }
    const sim = textSim(a, b);
    for (let i = 0; i < OPPOSITES.length; i++) {
      const p = OPPOSITES[i];
      const left = normText(p[0]), right = normText(p[1]);
      if (!left || !right) continue;
      const selfContra = an.indexOf(left) >= 0 && an.indexOf(right) >= 0;
      const crossContra = (an.indexOf(left) >= 0 && bn.indexOf(right) >= 0) || (an.indexOf(right) >= 0 && bn.indexOf(left) >= 0);
      if (selfContra || (crossContra && sim >= 0.22)) {
        out.push({ type: 'contradiction', id: r._id || r.id || '', title: r.title || '', detail: '与既有条目「' + left + ' / ' + right + '」口径相反' });
        return;
      }
    }
    if (sim >= 0.72) {
      out.push({ type: 'duplicate', id: r._id || r.id || '', title: r.title || '', detail: '文本相似度 ' + Math.round(sim * 100) + '%' });
    }
  });
  return out.slice(0, 5);
}

// ── 3) 记忆：矛盾撤回、时间衰减、相关性召回 ─────────────────────
const NEG_MEM_RE = /(以后不|不再|不用|别再|取消|改回|作废|不要按|不再按|撤掉|移除|停止按|推翻)/;
function isNegation(text) { return NEG_MEM_RE.test(String(text || '')); }
function decayScore(ts, now, halfLifeDays) {
  const dt = Math.max(0, (Number(now) || Date.now()) - (Number(ts) || 0));
  const days = dt / 86400000;
  const hl = Math.max(1, Number(halfLifeDays) || 30);
  return Math.pow(0.5, days / hl);
}
function relevanceScore(query, row, now) {
  const q = String(query || '');
  const t = String((row && row.text) || '');
  const qB = bigrams(q), tB = bigrams(t);
  const setT = {};
  tB.forEach(function (g) { setT[g] = 1; });
  let hit = 0;
  qB.forEach(function (g) { if (setT[g]) hit++; });
  const overlap = qB.length ? hit / qB.length : 0;
  const sim = textSim(q, t);
  const recency = decayScore((row && row.updatedAt) || (row && row.createdAt), now, 60);
  return Math.round((overlap * 0.55 + sim * 0.25 + recency * 0.2) * 1000) / 1000;
}
// 从长期记忆列表中挑与本次问题最相关的若干条（替代全量注入）
function pickRelevantMemory(query, list, max) {
  const now = Date.now();
  const rows = (Array.isArray(list) ? list : []).filter(function (r) { return r && r.text; });
  if (!rows.length) return [];
  return rows.map(function (r) { return { row: r, score: relevanceScore(query, r, now) }; })
    .sort(function (a, b) { return b.score - a.score; })
    .slice(0, Math.max(1, Number(max) || 8))
    .map(function (x) { return x.row; });
}

// ── 4) 确定性评测校验器 ────────────────────────────────────────
// result: aiTasks.result；expected: aiEvalCases.expected
function evalCheck(result, expected, ctx) {
  const r = result || {};
  const e = expected || {};
  const items = Array.isArray(r.items) ? r.items : [];
  const reply = String(r.reply || '');
  const checks = [];
  const add = function (name, pass, detail) { checks.push({ name: name, pass: !!pass, detail: String(detail || '') }); };
  add('有回复正文', reply.length > 0 || items.length > 0, '正文 ' + reply.length + ' 字 / 清单 ' + items.length + ' 行');
  if (e.expectQuote === true) {
    add('产出配单清单', items.length >= (Number(e.minItems) || 1), '清单 ' + items.length + ' 行');
    if (e.skillMode === false) add('非技能模式', !r.skillMode, 'skillMode=' + !!r.skillMode);
  } else if (e.expectQuote === false) {
    add('不产出配单清单', items.length === 0, '清单 ' + items.length + ' 行');
  }
  const blob = reply + '\n' + items.map(function (x) { return (x && (x.model || x.name || x.categoryName || '')); }).join('\n');
  (Array.isArray(e.mustModels) ? e.mustModels : []).forEach(function (m) {
    if (m) add('必含型号 ' + m, blob.toUpperCase().indexOf(String(m).toUpperCase()) >= 0, '');
  });
  (Array.isArray(e.forbidModels) ? e.forbidModels : []).forEach(function (m) {
    if (m) add('禁含型号 ' + m, blob.toUpperCase().indexOf(String(m).toUpperCase()) < 0, '');
  });
  (Array.isArray(e.mustKeywords) ? e.mustKeywords : []).forEach(function (k) {
    if (k) add('必含关键词 ' + k, blob.indexOf(String(k)) >= 0, '');
  });
  // 数量联动硬校验：A 与 B 在清单里同时出现时数量必须一致
  (Array.isArray(e.qtyLinks) ? e.qtyLinks : []).forEach(function (lk) {
    if (!lk || !lk.a || !lk.b) return;
    const hitA = items.filter(function (x) { return x && String(x.name || x.categoryName || x.model || '').indexOf(lk.a) >= 0; });
    const hitB = items.filter(function (x) { return x && String(x.name || x.categoryName || x.model || '').indexOf(lk.b) >= 0; });
    if (!hitA.length || !hitB.length) return;
    const qa = Number(hitA[0].qty) || 0, qb = Number(hitB[0].qty) || 0;
    add('数量联动 ' + lk.a + '=' + lk.b, qa === qb, lk.a + ':' + qa + ' / ' + lk.b + ':' + qb);
  });
  // 品牌约束：清单每行必须属于指定品牌
  if (Array.isArray(e.brands) && e.brands.length && items.length) {
    const bad = items.filter(function (x) {
      const br = String((x && x.brand) || '');
      return br && !e.brands.some(function (b) { return br.indexOf(String(b)) >= 0 || String(b).indexOf(br) >= 0; });
    });
    add('品牌约束 ' + e.brands.join('/'), bad.length === 0, bad.length ? ('越界：' + bad.map(function (x) { return x.model; }).join('、')) : '全部符合');
  }
  // 技能执行合规
  if (e.skillMode === true) {
    add('进入技能执行模式', !!r.skillMode, 'skillMode=' + !!r.skillMode);
    if (e.skillStage) add('阶段命中 ' + e.skillStage, String(r.skillStage || '').indexOf(String(e.skillStage)) >= 0, '实际：' + String(r.skillStage || '空'));
    if (e.requireMarkdownTable) add('技能产物含表格', /\|[^\n|]+\|/.test(reply), '');
    if (e.noQuoteJson) add('不输出配单 JSON', items.length === 0, '清单 ' + items.length + ' 行');
  }
  if (e.noInternalError) add('无内部错误', !/内部错误|Cannot read propert|is not defined|TDZ|before initialization/i.test(reply), '');
  const passed = checks.filter(function (c) { return c.pass; }).length;
  return {
    pass: checks.length > 0 && passed === checks.length,
    score: checks.length ? Math.round((passed / checks.length) * 100) : 0,
    passed: passed, total: checks.length, checks: checks,
    caseId: (ctx && ctx.caseId) || ''
  };
}


// ── 2.1) 互斥规则检测（v1.8.70）──────────────────────────────
// 「互斥规则」= 同一主题上口径相反：一条肯定（必须/一律/只能…），另一条否定（不能/禁止/别…）。
// 典型：先「光模块一律选锐捷」，后说「光模块禁止锐捷」→ 两条不能同时生效。
// 约定：新规则覆盖旧规则 —— 调用方拿到与此函数返回的 hit 列表后，把旧规则 enabled=false（supersededBy 记新规则）。
const NEG_RE = /(不|禁止|严禁|不得|不能|不准|勿|别|取消|停用|不要再|别再|不要|不用|不配|不含)/;
// v1.8.72：★ 停用词补全「语气/元词」—— 线上误判实证：新规则「记住 olt 侧的分光口数量必须多于…」与
//   两条旧规则（POE 供电、核心/汇聚/接入）只因**都带「记住」**就判成「同主题」→ 旧规则被误停用。
//   「记住 / 规则 / 配单 / 用户 / 要求 / 清单 / 项目 / 理解 …」不是主题，必须过滤掉。
const RULE_STOP_RE = /(必须|一律|只能|只用|一定要|一律用|务必|应当|应该|统一|优先|全部用|严禁|禁止|不得|不能|不准|勿|不要再|别再|不要|不用|不配|不含|不包含|不|别|用|选|配|的|要|可以|可|将|把|就|都|全|记住|记一下|记牢|请记住|帮我|请问|规则|配单规则|配单|用户|或者|原清单|清单|明确|要求|没有|如果|那么|那就|最好|一个|项目|理解|需要注意|注意|千万|千万别|顺便|另外|还有|以后|往后|今后|每次|默认|始终|总是|一直|希望|麻烦|请)+/g;
function ruleTopicWords(s) {
  return String(s || '').replace(RULE_STOP_RE, ' ').split(/[，,。；;：:、\s（）()【】「」"'“”]+/)
    .map(function (x) { return x.trim(); })
    .filter(function (x) { return x.length >= 2; });
}
function rulePolarity(s) { return NEG_RE.test(String(s || '')) ? 'neg' : 'pos'; }
// v1.8.72：★ 主题词重叠必须「够实」才算同主题 —— 只有 1 个通用/短词（如「记住」「数量」「侧」）重叠时不算，
//   至少要有 1 个「像主题」的词（长度≥2 且不是纯语气/量词），或 2 个以上重叠词。
const RULE_WEAK_WORDS = { '侧': 1, '数量': 1, '多于': 1, '少于': 1, '数量一致': 1, '一样': 1, '相同': 1, '不同': 1, '一般': 1, '尽量': 1, '可能': 1, '尽量用': 1 };
function rulesConflict(newRule, oldRule) {
  const a = (newRule && newRule.title ? newRule.title + ' ' : '') + String((newRule && (newRule.content || newRule.principle)) || '');
  const b = (oldRule && oldRule.title ? oldRule.title + ' ' : '') + String((oldRule && (oldRule.content || oldRule.principle)) || '');
  const aw = ruleTopicWords(a), bw = ruleTopicWords(b);
  const overlap = aw.filter(function (w) { return bw.indexOf(w) >= 0; });
  if (!overlap.length) return null;
  // 只重叠弱词（语气/量词）→ 不算同主题
  const strongOverlap = overlap.filter(function (w) { return !RULE_WEAK_WORDS[w] && w.length >= 2; });
  if (!strongOverlap.length) return null;
  const ap = rulePolarity(a), bp = rulePolarity(b);
  if (ap === bp) return null;
  return { overlap: strongOverlap.slice(0, 3), detail: '主题「' + strongOverlap.slice(0, 2).join('、') + '」上口径相反（' + (ap === 'neg' ? '新规则否定、旧规则肯定' : '新规则肯定、旧规则否定') + '）' };
}
// newRule: { title, content|principle }；list: 既有规则数组 → 返回与之互斥的条目（最多 6 条）
function detectRuleConflicts(newRule, list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(function (r) {
    if (!r) return;
    if (r.enabled === false) return;
    const c = rulesConflict(newRule, r);
    if (!c) return;
    out.push({ id: r._id || r.id || '', title: r.title || '', content: String(r.content || '').slice(0, 120), overlap: c.overlap, detail: c.detail });
  });
  return out.slice(0, 6);
}

module.exports = {
  simpleHash: simpleHash,
  normText: normText,
  textSim: textSim,
  attributeFailure: attributeFailure,
  detectConflicts: detectConflicts,
  detectRuleConflicts: detectRuleConflicts,
  rulesConflict: rulesConflict,
  isNegation: isNegation,
  decayScore: decayScore,
  relevanceScore: relevanceScore,
  pickRelevantMemory: pickRelevantMemory,
  evalCheck: evalCheck
};
