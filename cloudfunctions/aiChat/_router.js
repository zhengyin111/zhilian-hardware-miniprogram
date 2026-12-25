// cloudfunctions/aiChat/_router.js —— v1.8.45 AI 意图路由（把「用户说的」自动放到该去的板块）
//
// 背景：现在用户要自己判断「这条该进规则库还是关联库还是知识库」，还要手动去后台填字段；
//   AI 判不准 → 知识沉淀写了也不被调用（只有规则库/关联库才被强注入），用户感觉沉淀「没用」。
// 这里做「意图识别 + 目标路由」：
//   · rule   → 配单规则库 / 规则类沉淀（aiRules 或 aiKnowledge 偏好规则）：怎么选、什么时候必须/不要、口径
//   · relation → 产品关联 / 必配关系库（aiRelations）：A 必须配 B、A 配 B 几个、A 和 B 配套/同数量
//   · kb     → 知识沉淀（aiKnowledge 普通条目）：产品事实、参数、场景经验
//   · quote  → 配单（正常走 agent）
// 产出统一结构：
//   { kind:'rule'|'relation'|'kb'|'quote',
//     confidence:0~1, why:'判断理由',
//     rule?:{ text, principle, scopeHint },
//     relation?:{ name, parentType:'model'|'series'|'category', parent, required:[{role,min,qtyBy,hint}] },
//     kb?:{ title, content } }
// 纯函数、不依赖 db；aiChat / aiConfig 通过 require('./_router') 使用（AI 自动建档的入口在这里）。

// ── 信号词 ───────────────────────────────────────────────
// 配单动作（明确要出清单/报价/推荐）
const QUOTE_RE = /(配单|配一套|清单|报价|列一下|列出.*(型号|清单)|给我配|帮我配|给我出|要一套|来一套|整套|推荐一套|推荐.*型号|采购|下单|买|几台|多少台|需要多少|备选|列出型号|换成|换掉|改成|替换成|新装)/;
// 明确的配单动作（比 QUOTE_RE 更严：出现就几乎肯定是配单，哪怕句里有「以后/规则」）
const QUOTE_STRONG_RE = /(配一套|出个清单|出清单|列个清单|列一下清单|给我配|帮我配|给我出|要一套|来一套|整套|推荐一套|几台|多少台|需要多少|备选|报价|采购|下单|换成|换掉|改成|替换成)/;
// 规则/偏好类（以后怎么选、口径、必须/不要）
const RULE_RE = /(记住|记一下|记牢|以后|往后|今后|每次|一律|始终|固定|默认|作为规则|规则|偏好|口径|别再|不要再|不要总|必须|一定要|千万|禁止|不许|不能|只能|优先|首选|我们公司|本公司|都按|统一按)/;
// 关联/必配类（A 配 B、A 必须带 B、配套、同数量）
const REL_PARENT_RE = /(必须|一定要|必配|要配|需要配|得配|配套|一起配|同时配|缺一不可|少了.*不行|不带.*不行|都要带|必须带|按数量配|配比|同一数量|同数量|数量一致|数量要对应|数量对应|要对应|要匹配|一一对应|1:1|一比一)/;
// 数量/型号/角色词
// ⚠️ 顺序即优先级：长词必须排在短词前面 —— 「分光模块」含「光模块」、「分光口」含「光口」，
//    短词在前会把长词名截成泛称（v1.8.54 前「分光模块和分光口……对应」被识别成「必配光模块」）。
const ROLE_WORDS = ['机框', '机箱', '引擎', '电源', '板卡', '线卡', '分光模块', '光分路器', '分光器', '光模块', '分光口', '光口', '天线', '馈线', '跳线', '网线', '支架', '面板', '配线架', '光电转换器', '收发器', '模块盒', '理线架', 'PDU', '风扇', '电池', '内存', '硬盘', '模块'];
// 「按数量联动」的措辞：句里出现这些 → qtyBy='perItem'（必配项数量 = 父项数量 × factor）
const QTY_LINK_RE = /(数量要对应|数量对应|数量要一致|数量一致|要一致|同数量|同一数量|一一对应|1:1|一比一|有多少.{0,6}就必须|多少.{0,4}就.{0,4}最少|最少.{0,4}有|数量要匹配|数量匹配|按数量配)/;
// 父项（被配套的产品）优先挑「产成品」品类；「分光口 / 光口」是 OLT 上的接口，不当父项。
const PARENT_HINT_RE = /(模块|分光器|分光路器|光分路器|交换机|路由器|网关|机框|机箱|板卡|线卡|电源|天线|相机|录像机|硬盘|机柜|配线架|面板|跳线|网线|模块盒|收发器|光电转换器)/;
// 产品事实/参数类（知识沉淀 kb）
const KB_RE = /(是什么|什么是|区别|差异|参数|规格|支持|兼容|带得动|能带|功率|速率|带宽|距离|端口|几个口|多少口|原理|作用|用途|场景|适合|能不能|是否|怎么用|用法|介绍|说明)/;

function _sentences(text) { return String(text || '').split(/[。；;\n\r]+|(?<=[.!?])\s*/).map(function (x) { return x.trim(); }).filter(Boolean); }

// 抽型号（字母数字混排且含数字，或 4 位以上纯数字）
function _modelsIn(text) {
  const out = [];
  const s = String(text || '');
  (s.match(/[A-Za-z][A-Za-z0-9._-]{2,24}/g) || []).forEach(function (t) { if (/[0-9]/.test(t) && out.indexOf(t) < 0) out.push(t); });
  return out;
}

// 判断某个词是不是「角色/品类」（用于从关系句里取 parent 与 required.role）
function _roleOf(text) {
  const s = String(text || '');
  for (let i = 0; i < ROLE_WORDS.length; i++) { if (s.indexOf(ROLE_WORDS[i]) >= 0) return ROLE_WORDS[i]; }
  return '';
}

// 试着把一句话解析成「关联关系」：A 必须配 B / A 配 B 个 / A 和 B 配套(同数量)
//   支持：
//     「RG-NBF7006M 必须配电源和三块板卡」
//     「分光器和分光模块配套使用，数量要一致」
//     「每个 AP 要配一个 PoE 模块」
//     「分光模块和 OLT 端的分光口数量要对应」（v1.8.54：数量联动 perItem）
//   返回 null 或 { name, parentType, parent, required:[...], qtyLink?, factor? }
function parseRelationSentence(text) {
  const segs = _sentences(text);
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si];
    if (!REL_PARENT_RE.test(seg)) continue;
    // 去掉「以后/每次/记住」等前缀与语气词
    let t = seg.replace(/^(请|帮我|麻烦|另外|还有|记住|记一下|以后|每次|一律|默认|规则|作为规则|产品关联|关联)\s*[：:，,]?\s*/g, '').trim();
    if (!t) continue;
    const models = _modelsIn(t);
    // 数量联动（perItem）：「A 和 B 数量要对应 / 同数量 / 1:1」→ 必配项数量 = 父项数量 × factor
    const qtyLink = QTY_LINK_RE.test(t);
    // 「分光比 1:8」这种分光器“一进八出”是规格，不是配比 → 1:N 的 N 只当“每个 A 配 N 个 B”
    let factor = 1;
    const mRatio = t.match(/(\d{1,2})\s*:\s*(\d{1,2})/);
    if (mRatio) { const a = Number(mRatio[1]) || 1, b = Number(mRatio[2]) || 1; if (a === 1 && b > 1) factor = b; }
    // 1) 型号/系列/类别 作 parent
    let parent = '', parentType = 'category', role = '';
    if (models.length) { parent = models[0]; parentType = /^[A-Za-z]/.test(parent) ? 'model' : parentType; }
    // 2) 品类词：先取所有命中的「角色词」（按出现位置），再按“长词优先 + 父项优先”挑 parent
    let hits = [];
    try {
      const cand = ROLE_WORDS.map(function (w) { return { w: w, i: t.indexOf(w) }; }).filter(function (x) { return x.i >= 0; });
      // 去掉被更长词包含的短词（分光模块 vs 光模块 / 分光口 vs 光口 不重复）
      hits = cand.filter(function (x) { return !cand.some(function (y) { return y.w !== x.w && y.w.length > x.w.length && y.w.indexOf(x.w) >= 0 && y.i <= x.i && y.i + y.w.length >= x.i + x.w.length; }); })
        .sort(function (a, b) { return a.i - b.i; });
    } catch (eRh) { hits = []; }
    if (!parent && hits.length) {
      // 优先「产成品」品类当父项（分光模块 / 分光器 / 交换机…），接口词（分光口 / 光口）不当父项
      const pCand = hits.filter(function (x) { return PARENT_HINT_RE.test(x.w); })[0] || hits[0];
      parent = pCand.w; parentType = 'category';
      hits = hits.filter(function (x) { return x.w !== parent; });
      if (hits.length) role = hits[0].w;
    }
    if (!parent) continue;
    // 3) 必配项（role/min/qtyBy）
    const required = [];
    const addReq = function (w, min, qtyBy, hint) {
      const rw = String(w || '').trim().slice(0, 20);
      if (!rw || rw === parent) return;
      const hit = required.find(function (x) { return x.role === rw; });
      if (hit) { hit.min = Math.max(hit.min, min || 1); if (hint) hit.hint = hint; return; }
      // 数量联动的固定口径提示：每个「父」配 N 个「role」/ 数量 1:1 同数
      const linkHint = qtyLink ? (factor > 1 ? ('每个「' + parent + '」配 ' + factor + ' 个「' + rw + '」') : ('数量 1:1，与「' + parent + '」同数')) : '';
      required.push({ role: rw, min: Math.max(1, min || 1), qtyBy: (qtyBy === 'perItem' || qtyBy === 'slot' || qtyBy === 'port') ? qtyBy : (qtyLink ? 'perItem' : 'fixed'), hint: hint || linkHint });
    };
    // 句里用「和/与/及/、」并列多个角色（如「电源和三块板卡」）→ 每个角色都进必配
    hits.forEach(function (x) { addReq(x.w, 1, qtyLink ? 'perItem' : 'fixed', ''); });
    // 「配 3 块板卡」「电源 2 个」「三块板卡」之类的数量（阿拉伯数字 + 中文数字都认）
    const numOf = function (w) { const m = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 }; return /^\d+$/.test(w) ? Number(w) : (m[w] || 0); };
    const numRe = /(\d{1,2}|[一二两三四五六七八九十])\s*(个|块|台|只|根|条|路|片|套)?\s*([\u4e00-\u9fff]{2,6})/g;
    let mm;
    while ((mm = numRe.exec(t))) {
      const qn = numOf(mm[1]) || 0;
      const after = mm[3] || '';
      const rw = _roleOf(after) || _roleOf(mm[2] || '');
      if (qn > 0 && rw && rw !== parent) addReq(rw, qn, 'fixed', '');
    }
    // 「每个 AP 要配一个 PoE 模块」：parent 是被修饰的 A，required 是后面的角色
    const mEach = t.match(/(?:每|每个|每台|每个)\s*([\u4e00-\u9fff]{2,8})\s*(?:要|需|需要|必须|应)?\s*配\s*(\d{1,2}|[一二两三四五六七八九十])?\s*(?:个|块|台|只)?\s*([\u4e00-\u9fff]{2,6})/);
    if (mEach) {
      const pRole = _roleOf(mEach[1]) || mEach[1];
      if (pRole) { parent = pRole; parentType = 'category'; }
      const rr = _roleOf(mEach[3]) || mEach[3];
      const qn = numOf(mEach[2] || '一') || 1;
      if (rr && rr !== parent) addReq(rr, qn, 'fixed', '');
    }
    if (!required.length) {
      // 「A 要配 B」「A 需要配 B」通用句式：A 与 B 都从词里抽
      const mGen = t.match(/^([\u4e00-\u9fffA-Za-z0-9._-]{2,20}?)\s*(?:要|需要|必须|应|得)\s*配\s*([\u4e00-\u9fffA-Za-z0-9._-]{2,20}?)(?:[，,。；;]|$)/);
      if (mGen && mGen[1] && mGen[2]) {
        const p2 = _roleOf(mGen[1]) || mGen[1];
        const r3 = _roleOf(mGen[2]) || mGen[2];
        if (p2 && r3 && p2 !== r3) { parent = p2; parentType = 'category'; addReq(r3, 1, 'fixed', ''); }
      }
    }
    if (!required.length) continue;
    // 数量联动：凡是 qtyBy 不是 perItem 的必配项，补上「数量 1:1（或 1:N）」口径
    if (qtyLink) {
      required.forEach(function (x) {
        if (x.qtyBy !== 'perItem') {
          x.qtyBy = 'perItem';
          if (!x.hint) x.hint = factor > 1 ? ('每个「' + parent + '」配 ' + factor + ' 个「' + x.role + '」') : '数量 1:1，与「' + parent + '」同数';
        }
      });
    }
    const name = (parent + ' 必配 ' + required.map(function (x) {
      return x.role + '≥' + x.min + (x.qtyBy === 'perItem' ? (factor > 1 ? '×' + factor : '（同数）') : '');
    }).join('、')).slice(0, 60);
    return { name: name, parentType: parentType, parent: parent, required: required.slice(0, 8), qtyLink: qtyLink, factor: factor };
  }
  return null;
}

// 主入口：识别意图 + 路由
function routeIntent(text, opts) {
  const o = opts || {};
  const s = String(text || '').trim();
  const out = { kind: 'quote', confidence: 0.3, why: '默认按配单处理' };
  if (!s) return out;
  // ① 关联意图（最强的结构信号）：A 必配 B / 配套同数量
  if (REL_PARENT_RE.test(s)) {
    const rel = parseRelationSentence(s);
    if (rel) { out.kind = 'relation'; out.confidence = 0.85; out.why = '检测到「必配/配套/同数量」类说法'; out.relation = rel; return out; }
  }
  const hasQuote = QUOTE_RE.test(s);
  const hasQuoteStrong = QUOTE_STRONG_RE.test(s);
  const hasRule = RULE_RE.test(s);
  const hasKb = KB_RE.test(s);
  // ② 规则（偏好/口径）：有规则信号且没有明确要出清单；「记住/以后/每次/默认/规则」开头或「记住：」→ 即使句里带「方案/便宜」也算规则
  const ruleStrong = /^(请|帮我)?(记住|记一下|以后|往后|今后|每次|默认|一律|作为规则|规则|偏好)[：:，,\s]/.test(s) || /记住[：:]/.test(s);
  if ((hasRule && !hasQuoteStrong) || (ruleStrong && hasRule)) {
    out.kind = 'rule'; out.confidence = ruleStrong ? 0.9 : 0.8; out.why = '检测到「以后/每次/默认/必须/不要」等规则类说法';
    out.rule = { text: s.slice(0, 400), principle: s.slice(0, 200), scopeHint: 'chat' };
    return out;
  }
  // ③ 产品事实/参数问答 → 知识沉淀（kb）
  if (hasKb && !hasQuote) {
    out.kind = 'kb'; out.confidence = 0.6; out.why = '检测到产品事实/参数类问法';
    out.kb = { title: s.slice(0, 40), content: s.slice(0, 400) };
    return out;
  }
  return out;
}

module.exports = { routeIntent: routeIntent, parseRelationSentence: parseRelationSentence, _modelsIn: _modelsIn, _roleOf: _roleOf, ROLE_WORDS: ROLE_WORDS };
