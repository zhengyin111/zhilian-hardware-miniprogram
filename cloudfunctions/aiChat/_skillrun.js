// _skillrun.js —— v1.8.46：技能被调用后的「按技能执行」纯函数（无 db/wx 依赖，Node 可 require 做守门/单测）
//
// 背景：v1.8.15 起「调用技能」= 把技能内容塞进 system prompt，但配单 agent 的【输出格式】要求
//   最终回复必须是一个 json 代码块（配单清单），且【工具使用】还要求先查商品库再 verify_quote。
//   结果：模型即使读到了「招投标专家」技能（阶段0.5 页数确认门 / 合规预检报告 / 覆盖核对表 / 偏离表 /
//   五道质检门禁），最后也会被系统强行拉回配单 JSON → 用户看到的是表格/清单，和技能要求完全不像。
//   v1.8.46：当本次确实调用了技能（selected），按技能自己的要求执行：
//     ① 解析技能里的「阶段/步骤」顺序（阶段0 → 阶段0.5 → 阶段一 → … → 阶段五），排除正文里的同名标题重复；
//     ② 解析「必须产出的表/报告/模板」与「确认点 / 确认门」；
//     ③ 输出契约改为技能契约（不再要求配单 json 清单、不再走输出契约重试强拉 JSON）；
//     ④ 按会话历史/用户确认推进阶段（确认点 = 阻断式，绝不一次跳过）。

const SOFTWARE_ROLE_RE = /(投标|招标|技术标|评标|标书|施工组织设计|偏离表|合规预检|评分(表|项|点|标准|办法)|标底|中标|废标|否决项|页数确认门|章节撰写|合稿|质检门禁|投标文件|招标文件|采购文件|资格预审)/;

function cleanSkillName(name) { return String(name || '').replace(/[（(][^）)]*[）)]\s*$/, '').trim(); }

// 技能里「阶段 / 步骤」的有序清单。识别：「阶段0 xxx」「阶段0.5 xxx」「阶段一 xxx」「步骤1 xxx」「Step 1 xxx」。
// 只认行首（可带【】）的「编号 + 名称」；同名编号（正文里【阶段0.5 xxx】标题）合并为一条，保留第一个有正文描述的。
function stageLinesOf(skill) {
  const out = [];
  const seen = {};
  const t = String((skill && skill.content) || '');
  const lines = t.split(/\r?\n/);
  //   （v1.8.46 实测：阶段描述行有 88 字，原来 {0,60} 直接匹配失败 → 阶段0.5 丢失、确认门辨识不到）
  const re = /^\s*[【\[]?\s*(阶段\s*[0-9]+(?:\.[0-9]+)?|阶段\s*[一二三四五六七八九十]+|步骤\s*[0-9一二三四五六七八九十]+|Step\s*[0-9]+)\s*[】\]]?\s*([^\n]{0,200})$/;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    const m = raw.match(re);
    if (!m) continue;
    const label = String(m[1]).replace(/\s+/g, '').trim();
    const rest = String(m[2] || '').replace(/[。；;]+$/, '').trim();
    // 【阶段0.5 xxx】整行都是标题（正文里的分节标题）→ 不算「阶段描述行」
    const headingOnly = /^[【\[]/.test(raw) && /[】\]]$/.test(raw);
    if (headingOnly) continue;
    if (seen[label] !== undefined) continue;
    seen[label] = out.length;
    out.push({ label: label, desc: rest.slice(0, 80), text: (label + (rest ? ' ' + rest : '')).slice(0, 120) });
  }
  // 按阶段序号自然排序（阶段0 < 阶段0.5 < 阶段一 < 阶段二 …）
  const rank = function (lbl) {
    const t2 = String(lbl || '').replace(/\s+/g, '');
    const cn = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
    let m2 = t2.match(/阶段(\d+(?:\.\d+)?)/);
    if (m2) return Number(m2[1]);
    m2 = t2.match(/阶段([一二三四五六七八九十])/);
    if (m2) return cn[m2[1]] || 50;
    m2 = t2.match(/步骤(\d+)/); if (m2) return Number(m2[1]);
    m2 = t2.match(/步骤([一二三四五六七八九十])/); if (m2) return cn[m2[1]] || 50;
    m2 = t2.match(/Step(\d+)/i); if (m2) return Number(m2[1]);
    return 99;
  };
  out.sort(function (a, b) { return rank(a.label) - rank(b.label); });
  return out.slice(0, 16);
}

// 技能里「必须产出的表 / 报告 / 交付物」：取【…】段首标题里带 表/报告/模板/清单/门禁/预检/核对表 的
//   v1.8.59：再加兜底 —— 技能里常见的「## 技术偏离表」「### 覆盖核对表」「表格模板：…」这类写法也认，
//   原来只认【】，技能用 Markdown 标题写产物清单时会漏掉 → 模型不知道该出表。
function requiredTablesOf(skill) {
  const out = [];
  const t = String((skill && skill.content) || '');
  const pushNm = function (nm) {
    nm = String(nm || '').trim().replace(/^[：:]\s*/, '');
    if (!nm || nm.length < 2) return;
    if (/^阶段/.test(nm)) return;                   // 「【阶段一 xxx】」是阶段标题，不算产物
    if (/^(输出纯净规则|强制规则)/.test(nm)) return;
    if (out.indexOf(nm) >= 0) return;
    if (out.length >= 8) return;
    out.push(nm.slice(0, 44));
  };
  const re = /【([^【】\n]{2,44}(?:表|报告|模板|清单|门禁|预检)[^【】\n]{0,24})】/g;
  let m;
  while ((m = re.exec(t))) pushNm(m[1]);
  // 兜底①：Markdown 标题行「## 技术偏离表」「### 覆盖核对表」「# 合规预检报告」
  const reMd = /^[ \t]{0,3}#{1,4}\s+([^\n#]{2,44}?(?:表|报告|模板|清单|门禁|预检)[^\n#]{0,16})\s*$/gm;
  while ((m = reMd.exec(t))) pushNm(m[1]);
  // 兜底②：行首「输出：技术偏离表」「表格：覆盖核对表」这类冒号式
  const reCol = /^[ \t]*(?:输出|表格|交付物|产物)[：:]\s*([^\n]{2,40}?(?:表|报告|清单|模板)[^\n]{0,12})$/gm;
  while ((m = reCol.exec(t))) pushNm(m[1]);
  return out;
}

// 技能里的「确认点 / 确认门」：必须停下等用户确认的
function confirmGatesOf(skill) {
  const out = [];
  const t = String((skill && skill.content) || '');
  const re = /(确认点\s*#?\s*[0-9]+(?:\.[0-9]+)?|页数确认门|确认门)/g;
  let m;
  while ((m = re.exec(t))) { const s = String(m[1]).replace(/\s+/g, ''); if (s && out.indexOf(s) < 0) out.push(s); }
  return out.slice(0, 8);
}

function hasSoftwareRole(skill) {
  const txt = String((skill && skill.content) || '') + ' ' + String((skill && skill.desc) || '') + ' ' + String((skill && skill.name) || '');
  return SOFTWARE_ROLE_RE.test(txt);
}

// 阶段是否「确认型」（该阶段结束要等用户确认 / 或本身就是门）
function isGateStage(label) {
  const l = String(label || '');
  return /(0\.5|确认|门)/.test(l);
}

// 判断「当前会话执行到第几阶段」
//   history: [{role, content}]；message: 用户本轮消息
//   返回 { stageIdx, nextIdx, label, atGate, stages }
function stageProgressOf(skill, history, message, opts) {
  const o = opts || {};
  const stages = stageLinesOf(skill);
  const hist = Array.isArray(history) ? history : [];
  const msg = String(message || '');
  if (!stages.length) return { stageIdx: 0, label: '', desc: '', atGate: false, stages: [], lastIdx: -1, confirmed: false };
  const reOf = function (lbl) { return new RegExp(String(lbl).replace(/\s+/g, '\\s*')); };
  // 1) 优先读结构化会话状态（v1.8.48：不再每轮只靠正则反推历史文本）
  let lastIdx = -1;
  const st0 = o.state;
  if (st0 && Number.isInteger(st0.stageIdx) && st0.stageIdx >= 0) {
    lastIdx = st0.atGate ? st0.stageIdx : st0.stageIdx - 1;
  }
  // 2) 兜底：历史里最后一条 assistant 消息点名的阶段
  if (lastIdx < 0) {
    for (let i = hist.length - 1; i >= 0 && lastIdx < 0; i--) {
      const h = hist[i];
      if (!h || h.role !== 'assistant') continue;
      const txt = String(h.content || h.text || '');
      for (let s = stages.length - 1; s >= 0; s--) { if (reOf(stages[s].label).test(txt)) { lastIdx = s; break; } }
    }
  }
  // 3) 当前消息点名阶段（「进入阶段二」「按阶段一继续」）→ 覆盖
  let nameIdx = -1;
  for (let s = 0; s < stages.length; s++) { if (reOf(stages[s].label).test(msg)) nameIdx = s; }
  // v1.8.48：确认门防误判 —— 「好的，换个型号 / 改成 8 口 / 再看看」不是确认，不能跳过确认点
  const pureConfirm = /^(请|我)?(确认|同意|可以|好的|好|继续|开始|进入|下一步|按这个|没问题|就这么|按这个页数|就按|确认页数|确认页数\s*\d+)[。！!～~\s]*$/.test(msg)
    || /(确认页数|确认这是|我确认|就按这个页数|确认进入)/.test(msg);
  const hasRewrite = /(换|改|不要|重新|少配|多配|预算|再看看|重做|替换|调整|去掉|加一个)/.test(msg);
  const isConfirm = pureConfirm || (!hasRewrite && /(确认|同意|可以|好的|好|继续|开始|进入|下一步|按这个|没问题|就这么|按这个页数|就按)/.test(msg));
  const isStageCmd = /(阶段|步骤|确认|继续|开始|进入|下一步|按这个|同意|写到第|写完第)/.test(msg);
  if (isStageCmd && nameIdx >= 0) lastIdx = nameIdx;
  // 3) 计算本轮应该做的事
  let nextIdx, atGate = false, gateLabel = '';
  if (lastIdx < 0) {
    nextIdx = 0;                                   // 从头开始
  } else if (isGateStage(stages[lastIdx].label)) {
    gateLabel = stages[lastIdx].label;
    if (isConfirm) nextIdx = Math.min(stages.length - 1, lastIdx + 1);   // 确认了 → 下一阶段
    else { nextIdx = lastIdx; atGate = true; }                          // 停在确认门等确认
  } else {
    nextIdx = Math.min(stages.length - 1, lastIdx + 1);
  }
  const cur = stages[nextIdx] || { label: '', desc: '' };
  return { stageIdx: nextIdx, label: cur.label || '', desc: cur.desc || '', atGate: atGate, gateLabel: gateLabel, stages: stages, lastIdx: lastIdx, confirmed: isConfirm };
}

// 本轮注入 system 的「技能执行契约」
// v1.8.83：技能正文里工具名归一化 —— 技能（配单专家等）写的是旧工具名 lookup_price / search_models / check_models，
//   但系统白名单只有 search_products / get_product_detail / match_product / list_categories / check_duplicate / verify_quote；
//   模型照技能去调不存在的工具 → tool not allowed 或空转。注入前统一换成真实工具名。
function normalizeSkillTools(text) {
  let t = String(text || '');
  t = t.replace(/\blookup_price\b/g, 'verify_quote（核价/回查）');
  t = t.replace(/\bsearch_models\b/g, 'search_products');
  t = t.replace(/\bcheck_models\b/g, 'get_product_detail / verify_quote');
  // v1.8.83：技能里「组合用 + 连接」的写法与系统清单契约「一个型号一行」冲突 → 统一为各占一行
  t = t.replace(/用\s*["'“”‘’「」【】＋]?\s*\+\s*["'“”‘’「」【】]?\s*连接/g, '拆成各自独立的一行（每个组成型号一行）');
  return t;
}

function buildSkillContract(skill, opts) {
  opts = opts || {};
  const s = skill || {};
  const nm = cleanSkillName(s.name) || '技能';
  const stages = stageLinesOf(s);
  const tables = requiredTablesOf(s);
  const gates = confirmGatesOf(s);
  const sw = hasSoftwareRole(s);
  const st = opts.stage || stageProgressOf(s, (opts.history) || [], (opts && opts.message) || '', { state: opts.state });
  const lines = [];
  lines.push('【技能执行契约 · 本次已调用技能「' + nm + '」—— 必须按技能说明执行；与下方「配单清单 JSON」等规则冲突时，一律以本契约为准】');
  if (sw) {
    lines.push('1. 本次不是配单：不要生成配单清单 JSON（items/strategy/alternatives 那套），也不要去查商品库凑型号。请按技能说明里的工作流一步步做，输出技能要求的报告、表格、大纲、正文或偏离表。');
    lines.push('2. 表格一律按技能说明里的列名/字段逐列输出（Markdown 表格：首行表头 + 分隔行 |---|---| + 每行数据）：列名、顺序、覆盖状态符号（✅/⚠️/❌）、编号规则照技能模板来，不能改写成配单表（型号/数量/单价）。');
    lines.push('3. 确认点是阻断式的：走到技能里的「确认点 / 页数确认门」时，先把该阶段要求的产物完整列出，然后停下来等用户确认；不要替用户确认，也不要跳过确认点直接写正文。');
    if (stages.length) {
      lines.push('4. 技能共 ' + stages.length + ' 个阶段，按顺序执行：' + stages.map(function (x, i) { return '[' + (i + 1) + '] ' + x.label + (x.desc ? '（' + x.desc.slice(0, 28) + '）' : ''); }).join(' → '));
      if (st.label) {
        lines.push('   · 本轮改做：' + st.label + (st.desc ? '（' + st.desc.slice(0, 60) + '）' : '') + '。只做这一阶段，不要一次把后续阶段全做了。');
        if (st.atGate) lines.push('   · 上一阶段是确认点（' + (st.gateLabel || '') + '）：用户尚未确认 → 请把上一阶段的产物再明确列出并等用户回复「确认/继续」，不要往下做。');
      }
    } else {
      lines.push('4. 请按技能说明里写明的步骤顺序执行，不要跳到最终成品。');
    }
    if (tables.length) lines.push('5. 本次必须产出技能要求的这些成果：' + tables.map(function (x) { return '「' + x + '」'; }).join('、') + '（列名/顺序/符号照技能模板；必须输出 Markdown 表格：首行表头 + 分隔行 |---|---| + 数据行，不要只写文字代替表格）。');
    if (gates.length) lines.push('6. 技能写明的确认点：' + gates.slice(0, 6).join('、') + '。到这些点必须停下等用户确认。');
    lines.push('7. 回复就是给用户看的阶段交付物（Markdown 标题/表格/列表可用）；不要输出配单 JSON 代码块，不要写「继续问」列表，不要把技能原文整段复述给用户。');
  } else {
    lines.push('1. 本次已调用技能「' + nm + '」：先按技能说明里的步骤、要求与输出格式执行；若技能要求产出表格或清单，按技能规定的列/字段输出。');
    lines.push('2. 若技能没有要求配单清单，不要强行生成配单 JSON；技能里的确认点先产出再停下等确认。');
    if (stages.length) {
      lines.push('3. 技能共 ' + stages.length + ' 个阶段：' + stages.map(function (x) { return x.label; }).join(' → ') + '；本轮改做：' + (st.label || stages[0].label) + '。');
    }
  }
  return lines.join('\n');
}

// 给 runAgentLoop 的【工具使用】system 加一句：技能模式别被它引导去查商品库、凑清单
function skillToolHintAddon(skill) {
  if (hasSoftwareRole(skill)) {
    return '\n【技能模式】本次已调用技能「' + cleanSkillName(skill && skill.name) + '」：上面的配单工具（search_products / verify_quote 等）不需要使用；按技能说明的阶段与产物执行，最终回复是给用户看的技能交付物（可用 Markdown 表格），不要输出配单 JSON 清单。';
  }
  return '';
}

// 本轮「执行阶段」留痕标题（给任务/结果/前端显示「技能阶段」）
function stageTitleOf(skill, opts) {
  const st = stageProgressOf(skill, (opts && opts.history) || [], (opts && opts.message) || '', { state: opts && opts.state });
  if (!st.stages.length) return '';
  return st.label ? (st.label + (st.atGate ? '（等待确认）' : '')) : '';
}

// v1.8.48：可持久化的技能执行状态（存 aiSkillRuns，供下一轮结构化推进）
function skillRunStateOf(skill, history, message, opts) {
  const st = stageProgressOf(skill, history, message, opts);
  return {
    stageIdx: st.stageIdx, label: st.label, atGate: !!st.atGate,
    gateLabel: st.gateLabel || '', confirmed: !!st.confirmed,
    totalStages: (st.stages || []).length, updatedAt: Date.now()
  };
}

module.exports = {
  SOFTWARE_ROLE_RE: SOFTWARE_ROLE_RE,
  stageLinesOf: stageLinesOf,
  requiredTablesOf: requiredTablesOf,
  confirmGatesOf: confirmGatesOf,
  hasSoftwareRole: hasSoftwareRole,
  isGateStage: isGateStage,
  stageProgressOf: stageProgressOf,
  skillRunStateOf: skillRunStateOf,
  buildSkillContract: buildSkillContract,
  normalizeSkillTools: normalizeSkillTools,
  skillToolHintAddon: skillToolHintAddon,
  stageTitleOf: stageTitleOf,
  cleanSkillName: cleanSkillName
};
