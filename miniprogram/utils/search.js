// utils/search.js
// 产品模糊搜索：依据型号 / 品牌 / 类别 / 参数 / 单位 任意片段，
// 且支持「路由器」能命中、「家用路由器」也能命中（中文逐字匹配，顺序无关）。

function norm(s) {
  return (s == null ? '' : String(s)).toLowerCase().trim();
}

// 是否含中日韩统一表意文字（这里只覆盖常用汉字区）
function isCJK(ch) {
  return ch && /[一-鿿]/.test(ch);
}

// 类别 id → 名称：本地缓存 catNameMap → 原始值兜底。
function categoryName(id) {
  if (!id) return '';
  try {
    const map = wx.getStorageSync('catNameMap') || {};
    if (map[id]) return map[id];
  } catch (e) { /* 存储不可用：继续走原始值兜底 */ }
  // 导入时类别名不在预设列表内，categoryId 会存成原始类别名，直接展示
  return /^cat_/.test(id) ? '' : id;
}

// 把商品拼成一段小写可搜文本：型号 + 名称 + 品牌 + 类别名 + 摘要 + 参数(label/value) + 单位
function buildSearchText(p) {
  const parts = [
    p.model || '',
    p.name || '',
    p.brand || '',
    categoryName(p.categoryId) || '',
    p.summary || '',
    p.unit || ''
  ];
  if (Array.isArray(p.params)) {
    p.params.forEach(function (pa) {
      if (!pa) return;
      if (pa.label) parts.push(pa.label);
      if (pa.value) parts.push(pa.value);
    });
  }
  return parts.join(' ');
}

// 模糊匹配 + 乱序匹配（v1.6.27：参数书写方式因人而异，顺序不同也要能搜到）
//
// 命中条件（满足其一即命中）：
//  1) 空关键词 → 命中
//  2) 关键词整体是目标的子串（"路由器" 命中 "家用无线路由器"）
//  3) 关键词按空白分词后，每个词都能在目标里找到（AND，"家用 千兆"）
//  4) 关键词的字符/词元「打乱顺序」后仍全部出现在目标里：
//       - 中文：逐字出现即可（"家用路由器" → 家/用/路/由/器 都在）
//       - 英文/数字：把关键词拆成词元（连续字母数字算一个词元，如 "8口" 拆成 "8"+"口"，
//         "sfp10g" 拆成 "sfp"+"10"+"g"），每个词元都能在目标里找到 → 命中
//         （"千兆8口" 能搜到 "8口千兆"/"8 口 千兆"，"10G SFP+" 能搜到 "SFP+ 10G"）
//  5) 子序列匹配：关键词的每个字符按顺序（允许中间有别的字）出现在目标里
//     （"家用路由" 命中 "家用无线路由器"、"8口千兆" 命中 "8口 千兆 交换机"）
function fuzzyMatch(text, keyword) {
  return hitLevel(text, keyword) > 0;
}

// ══════ 搜索引擎（v1.6.87 重写：输入不再被打断）══════
// 真机反馈（v1.6.85 之后）：① 输入后内容会被清掉 / 被打断；② 搜索还是太慢。
// 根因不是某一处慢，而是「每一帧都在算大活」：
//   · onSearch 同步执行「全量过滤（2000 条）+ 排序 / 续排」—— 一次 50~300ms，输入法 4~6 个字上屏 × 连续触发
//     → 主线程被占满，键盘 / 输入框（逻辑层）会被渲染层回写覆盖 → 输入内容被清掉、光标跳走；
//   · 预览态算完还要 setData 整块 products（60 条商品对象，几十 KB 跨线程序列化），每次按键一次；
//   · 260ms 后「提交」又一次全量精确排序（searchSorted 2000 条逐条 matchScore）+ 又一次 setData。
// 现在：
//   · 输入（onSearch）**同步只做一件事**：把 keyword 写进 data（一次极小 setData）—— 不计算、不卡键盘；
//   · 真正的过滤 / 排序放到 **显示更新时（rAF / 25~40ms 空闲）**做一次，**一拍最多一次**，永远不排队；
//   · 过滤先走超轻量通道：模型 / 名称 / 品牌直接子串匹配（不拼全文、不算分、不算子序列）——
//     2000 条模型数组一次 indexOf 是 0.1ms 级；命中不足时才回退完整 fuzzyMatch；
//   · 排序：只排前一页（pageSize=60）用「分数 + 命中档位」，其余命中保持原序跟在后面；
//     排序结果按 (关键词, 数据版本) 记忆，同一个词第二次输入（删除一个字再打回来）直接命中缓存；
//   · 全量精确排序（sortByMatchPriority / searchSorted）只在「键盘搜索键」时做一次，不再有「停顿 260ms 后重排」这种打扰。
const _cache = (typeof WeakMap === 'function') ? new WeakMap() : null;
function _entryOf(p) {
  if (!p || typeof p !== 'object' || !_cache) return null;
  let e = _cache.get(p);
  if (!e) { e = { t: buildSearchText(p), m: new Map() }; _cache.set(p, e); }
  return e;
}
function _hitOf(p, kw) {
  const e = _entryOf(p);
  if (!e) {
    const t = buildSearchText(p);
    const h = hitLevel(t, kw) > 0;
    return { h: h, sc: h ? matchScore(p, kw) : -1 };
  }
  let r = e.m.get(kw);
  if (r && r.sc != null) return r;
  if (!r) { r = { h: hitLevel(e.t, kw) > 0, sc: null }; if (e.m.size > 64) e.m.clear(); e.m.set(kw, r); }
  return r;
}
function _scoreOf(p, kw) {
  const r = _hitOf(p, kw);
  if (r.sc == null) r.sc = r.h ? matchScore(p, kw) : -1;
  return r.sc;
}
// 只做「命中过滤」不做排序（完整模糊匹配版，保留导出）
function filterHit(list, kw) {
  const k = (kw || '').trim();
  const src = list || [];
  if (!k) return src;
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const p = src[i];
    if (p && _hitOf(p, k).h) out.push(p);
  }
  return out;
}

// ══════ v1.6.88：倒排索引版 fastFilter（输入即出结果的关键）══════
//   2000 条商品 × 每次输入 1 条 — 以前要逐条 indexOf 拼串（还要 toLowerCase）：
//   现在**建一次索引**（每款商品一个检索文本 = 型号+名称+品牌 小写 + 它的「单字 / 2-gram」集合），
//   查询时按关键词取「倒排表」的交集（2-gram 命中优先，单字兜底）—— 只碰命中候选，O(hit)。
//   关键词是中文就按「逐字乱序」（与 hitLevel 的中文乱序口径一致）；英文数字按子串。
const _invCache = (typeof WeakMap === 'function') ? new WeakMap() : null;
function _indexOf(list) {
  // 以数组身份缓存（this.all 同一引用 → 一次构建、多次查询）
  if (!_invCache || !list || typeof list !== 'object') return null;
  let e = _invCache.get(list);
  if (e) return e;
  const n = list.length;
  const grams = new Map();   // gram → 下标的位图（用 Set 存下标更省内存，2000 条 × 若干 gram 可接受）
  const lower = new Array(n);
  const push = function (g, i) {
    let a = grams.get(g);
    if (!a) { a = []; grams.set(g, a); }
    a.push(i);
  };
  for (let i = 0; i < n; i++) {
    const p = list[i];
    // v1.6.88：索引字段与旧版 fastFilter 一致 —— 型号 / 名称 / 品牌 / **摘要**（旧版含 summary；之前漏了它，
    //   搜「网络交换机」这类靠 summary 命中的词会搜不到 —— 守门当场抓到）
    const t = String((p && p.model) || '') + ' ' + String((p && p.name) || '') + ' ' + String((p && p.brand) || '') + ' ' + String((p && p.summary) || '');
    const lt = t.toLowerCase();
    lower[i] = lt;
    // 单字（中文）与 2-gram（任意 2 字符）—— 两个 seen 分开，避免「单字 c 与 2-gram c+? 同为 key」互相挡
    const seen1 = new Set();
    const seen2 = new Set();
    for (let j = 0; j < lt.length; j++) {
      const c = lt[j];
      if (c === ' ') continue;
      if (!seen1.has(c)) { seen1.add(c); push(c, i); }
      if (j + 1 < lt.length && lt[j + 1] !== ' ') {
        const g = c + lt[j + 1];
        if (!seen2.has(g)) { seen2.add(g); push(g, i); }
      }
    }
  }
  e = { grams: grams, lower: lower };
  _invCache.set(list, e);
  return e;
}

// v1.6.88：粗过滤（型号/名称/品牌 子串 + 中文逐字乱序）—— 走倒排索引，O(hit)
function fastFilter(list, kw) {
  const k = (kw || '').trim();
  const src = list || [];
  if (!k) return src;
  const norm = k.toLowerCase();
  const idx = _indexOf(src);
  if (!idx) return src;
  const n = src.length;
  const isCjk = /[\u4e00-\u9fff]/.test(norm);
  const out = [];
  if (!isCjk) {
    // 英文数字：直接子串 —— 取最稀有 gram（长度≥2 的部分）的倒排表当候选
    let cand = null;
    for (let g = 0; g + 1 < norm.length; g++) {
      const gr = norm.slice(g, g + 2);
      if (gr.indexOf(' ') >= 0) continue;
      const a = idx.grams.get(gr);
      if (!a) { cand = []; break; }
      if (!cand || a.length < cand.length) cand = a;
    }
    if (!cand) cand = null;
    if (cand) {
      for (let i = 0; i < cand.length; i++) {
        const pi = cand[i];
        const lt = idx.lower[pi];
        if (lt.indexOf(norm) >= 0) out.push(src[pi]);
      }
    } else {
      // 太短（1 个字符）：走单字倒排
      const a = idx.grams.get(norm[0]);
      if (a) for (let i = 0; i < a.length; i++) { const pi = a[i]; if (idx.lower[pi].indexOf(norm) >= 0) out.push(src[pi]); }
    }
    return out;
  }
  // 中文：逐字乱序 —— 取最稀有字的倒排表当候选，再逐字确认
  let cand = null;
  const chars = [];
  for (let j = 0; j < norm.length; j++) { const c = norm[j]; if (c !== ' ' && chars.indexOf(c) < 0) chars.push(c); }
  for (let j = 0; j < chars.length; j++) {
    const a = idx.grams.get(chars[j]);
    if (!a) { cand = []; break; }
    if (!cand || a.length < cand.length) cand = a;
  }
  if (!cand) return out;
  for (let i = 0; i < cand.length; i++) {
    const pi = cand[i];
    const lt = idx.lower[pi];
    let ok = true;
    for (let j = 0; j < chars.length; j++) { if (lt.indexOf(chars[j]) < 0) { ok = false; break; } }
    if (ok) out.push(src[pi]);
  }
  return out;
}

// 独立评分缓存：sm = Map(kw → Map(product → score))。
//   为什么不让 searchSorted 依赖 _hitOf：_hitOf 的缓存键是「整段 buildSearchText + hitLevel」——
//   2000 条 × 每次重算 30+ 次 indexOf/逐字检查 = 80~300ms；而 fastFilter 已经保证每条命中，
//   这里只需要 matchScore（6 个字段 × hitLevel，但每个字段只跑一次），2000 条约 15~35ms。
let _scoreMemo = null;
function _scoreMemoOf(kw) {
  if (!_scoreMemo || _scoreMemo.size > 32) _scoreMemo = new Map();
  let m = _scoreMemo.get(kw);
  if (!m) { m = new Map(); _scoreMemo.set(kw, m); }
  return m;
}
function _scoreFast(p, kw, memo) {
  if (!p || typeof p !== 'object') return matchScore(p, kw);
  let v = memo.get(p);
  if (v === undefined) { v = matchScoreFast(p, kw).score; memo.set(p, v); }
  return v;
}

// 完整排序（键盘搜索键时用一次）：按匹配分降序，同分保持原顺序
function searchSorted(list, kw) {
  const k = (kw || '').trim();
  const src = list || [];
  if (!k) return { list: src, scores: [] };
  const memo = _scoreMemoOf(k);
  const hit = [];
  const scs = [];
  for (let i = 0; i < src.length; i++) {
    const p = src[i];
    if (!p) continue;
    // 命中判定交给调用方 / fastFilter；这里只做评分（searchSorted 语义 = 「对已命中列表排序」）
    hit.push(p); scs.push(_scoreFast(p, k, memo));
  }
  const order = hit.map(function (_, i) { return i; });
  order.sort(function (a, b) { return (scs[b] - scs[a]) || (a - b); });
  return { list: order.map(function (i) { return hit[i]; }), scores: order.map(function (i) { return scs[i]; }) };
}

// v1.6.87：只把「前 limit 条」按匹配分排好 —— 其余命中保持输入顺序跟在后面（命中不丢）。
//   列表首屏只渲染 limit 条，排全量没有意义。
//   为了「输入第一下也不卡」：带时间预算的懒评分 ——
//     · 上次 top（memo）里的条目优先算分（它们最可能是这次的前 limit）；
//     · 再到其余命中里补分，超过预算（10ms）就停，剩下的按原序接在后面；
//     · 同一个关键词第二次进来时分数全在缓存里（0 成本），直接排全量。
function topSorted(hits, kw, limit, memo) {
  const arr = hits || [];
  const n = arr.length;
  if (!n) return [];
  const N = Math.max(1, limit || 60);
  const cache = _scoreMemoOf(kw);
  const prevTop = Array.isArray(memo) ? memo : [];
  const scored = [];
  const used = new Set();
  const t0 = Date.now();
  // ① 上次 top 优先评分（命中项里还在的）
  for (let i = 0; i < prevTop.length; i++) {
    const p = prevTop[i];
    if (!p || used.has(p)) continue;
    let v = cache.get(p);
    if (v === undefined) { v = matchScoreFast(p, kw).score; cache.set(p, v); }
    used.add(p); scored.push({ p: p, sc: v });
  }
  // ② 其余命中补分（带预算）
  for (let i = 0; i < n; i++) {
    const p = arr[i];
    if (used.has(p)) continue;
    let v = cache.get(p);
    if (v === undefined) {
      if (Date.now() - t0 > 10) { scored.push({ p: p, sc: -1e15 + n - i }); continue; }
      v = matchScoreFast(p, kw).score; cache.set(p, v);
    }
    used.add(p); scored.push({ p: p, sc: v });
  }
  scored.sort(function (a, b) { return b.sc - a.sc; });
  return scored.map(function (x) { return x.p; });
}

// v1.6.88：只对「前 pageSize 条」精确排序（其余命中保持输入序跟在后面）—— 给「提交」用。
//   2000 条命中时只算前 N 条的 matchScore，而不是全部；其余按原序补在后面（命中不丢）。
function pageSorted(hits, kw, limit) {
  const arr = hits || [];
  const n = arr.length;
  if (!n) return [];
  const N = Math.max(1, limit || 60);
  if (n <= N) return sortByMatchPriority(arr, kw);
  // 先按「匹配度粗分」取前 N？为了不重复算分：对全部用 matchScoreFast 算但带预算（10ms），
  //   超预算则直接用原序取前 N（用户看到的绝大多数命中是标题/型号命中，原序也合理）。
  const t0 = Date.now();
  const sc = new Array(n);
  let i = 0;
  for (; i < n; i++) {
    if (Date.now() - t0 > 10) break;
    sc[i] = matchScoreFast(arr[i], kw).score;
  }
  if (i >= n) {
    const order = new Array(n);
    for (let j = 0; j < n; j++) order[j] = j;
    order.sort(function (a, b) { return (sc[b] - sc[a]) || (a - b); });
    return order.map(function (j) { return arr[j]; });
  }
  // 超预算：预算内已评分的部分按分数取前 N，剩下的按原序
  const head = [];
  for (let j = 0; j < i; j++) head.push({ p: arr[j], sc: sc[j] });
  head.sort(function (a, b) { return (b.sc - a.sc) || 0; });
  const res = head.slice(0, N).map(function (x) { return x.p; });
  const used = new Set(res);
  for (let j = 0; j < n && res.length < N; j++) { const p = arr[j]; if (!used.has(p)) { used.add(p); res.push(p); } }
  for (let j = 0; j < n; j++) { const p = arr[j]; if (!used.has(p)) { used.add(p); res.push(p); } }
  return res;
}

// 给「预览续排」用：已知上一次的 top（按上次关键词排好序）。
// 新关键词下：上一次 top 里仍命中的按原序保留；只有不够 limit 时，才对剩余命中补分（带预算）。
// 典型：用户先搜「交换机」再补打「千」→ 上次 top 仍然适用，0 次补分。
function topFromMemo(hits, kw, limit, prevTop) {
  const arr = hits || [];
  const n = arr.length;
  if (!n) return [];
  const N = Math.max(1, limit || 60);
  const prev = Array.isArray(prevTop) ? prevTop : [];
  const picked = [];
  const used = new Set();
  // 上一轮 top 里「这次仍命中」的才留下（用倒排索引/子串快速判定，不做完整 hitLevel）
  const norm = String(kw || '').trim().toLowerCase();
  const hitOf = function (p) {
    if (!p) return false;
    const t = String(p.model || '') + ' ' + String(p.name || '') + ' ' + String(p.brand || '') + ' ' + String(p.summary || '');
    const lt = t.toLowerCase();
    if (lt.indexOf(norm) >= 0) return true;
    if (/[\u4e00-\u9fff]/.test(norm)) {
      for (let j = 0; j < norm.length; j++) { if (norm[j] !== ' ' && lt.indexOf(norm[j]) < 0) return false; }
      return true;
    }
    return false;
  };
  for (let i = 0; i < prev.length && picked.length < N; i++) {
    const p = prev[i];
    if (!p || used.has(p)) continue;
    if (!hitOf(p)) continue;
    used.add(p); picked.push(p);
  }
  if (picked.length >= N) {
    const headSet = new Set(picked.slice(0, N));
    const out = picked.slice(0, N);
    for (let i = 0; i < n; i++) { if (!headSet.has(arr[i])) out.push(arr[i]); }
    return out;
  }
  // 不够 N：把其余命中排在后面（保持输入序，命中不丢）
  for (let i = 0; i < n; i++) { if (!used.has(arr[i])) { used.add(arr[i]); picked.push(arr[i]); } }
  return picked;
}

// v1.6.88：页 diff —— 新旧两页渲染项（products 数组）里只挑「位置内容变了」的下标，
//   给调用方 setData({ 'products[i]': item })。清空搜索（从「搜索命中页」回到「默认首页」）时
//   往往大部分位置没变 → 只 setData 差异项（几十字节），不再整页 60 条重新跨线程传输。
function diffPages(oldList, newList) {
  const a = oldList || [];
  const b = newList || [];
  const out = {};
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x && y && x.id === y.id && x.sepText === y.sepText) continue;
    out[i] = y === undefined ? null : y;
  }
  return out;
}

// 命中强度（0 = 未命中；越大越强）—— 既用于 fuzzyMatch 的判定，也用于匹配度打分
// 强度阶梯：整体子串 > 多词/乱序全中 > 子序列
function hitLevel(text, keyword) {
  const t = norm(text);
  const k = norm(keyword);
  if (!k) return 0;
  if (!t) return 0;
  if (t.indexOf(k) >= 0) return 4;                 // 整体子串（最强）

  const tokens = k.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    // 多词 AND：每个词都要出现（子串）
    return tokens.every(function (tok) { return t.indexOf(tok) >= 0; }) ? 3 : 0;
  }
  // 单段：拆词元（中文逐字 / 英文数字连续块）
  if (isCJK(k)) {
    let all = true;
    for (let i = 0; i < k.length; i++) { if (t.indexOf(k[i]) < 0) { all = false; break; } }
    if (all) return 3;                              // 中文逐字（乱序也认）
  }
  // 英文/数字：拆成「字母串 / 数字串 / 单个汉字」词元，每个词元都要在目标里出现
  const segs = tokenize(k);
  if (segs.length && segs.every(function (sg) { return t.indexOf(sg) >= 0; })) return 3;
  // 子序列：关键词按顺序、允许跳字地出现在目标中
  if (subseqMatch(t, k)) return 2;
  return 0;
}

// 把关键词拆成词元：连续的字母数字为一个词元，中文单字为一个词元
function tokenize(k) {
  const out = [];
  const s = String(k || '');
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/[\u4e00-\u9fff]/.test(ch)) { out.push(ch); i++; continue; }
    if (/[a-z0-9]/.test(ch)) {
      let j = i;
      // 同类型连续：字母串 / 数字串（避免把 "10g" 当一个整体，拆成 "10"+"g"）
      const isDigit = /[0-9]/.test(ch);
      while (j < s.length && (isDigit ? /[0-9]/.test(s[j]) : /[a-z]/.test(s[j]))) j++;
      out.push(s.slice(i, j)); i = j; continue;
    }
    if (ch === ' ' ) { i++; continue; }   // 空格不参与
    i++;                                    // 其它符号（+ - . 等）忽略
  }
  return out;
}

// 子序列匹配：keyword 的每个字符按顺序出现在 text 里（允许中间夹别的字）
function subseqMatch(t, k) {
  let i = 0;
  for (let j = 0; j < t.length && i < k.length; j++) {
    if (t[j] === k[i]) i++;
  }
  return i >= k.length;
}

// ══════ v1.6.26/v1.6.27：搜索命中的优先级 + 匹配度 ══════
// 需求：型号命中优先，参数内命中排后；并按「匹配度」排序（打乱顺序/部分字也能搜到，越贴合越靠前）。
// 返回命中档位（数字越小越靠前）：
//   0 = 型号命中（model 命中）
//   1 = 名称 / 品牌 / 类别 / 摘要 / 单位 命中
//   2 = 参数（params label/value）命中
//   3 = 未命中
function matchPriority(p, keyword) {
  const kw = (keyword || '').trim();
  if (!kw) return 1;
  if (!p) return 3;
  if (hitLevel(String(p.model || ''), kw) > 0) return 0;
  const other = [p.name || '', p.brand || '', categoryName(p.categoryId) || '', p.summary || '', p.unit || ''].join(' ');
  if (hitLevel(other, kw) > 0) return 1;
  let paramText = '';
  if (Array.isArray(p.params)) {
    p.params.forEach(function (pa) { if (pa) { if (pa.label) paramText += ' ' + pa.label; if (pa.value) paramText += ' ' + pa.value; } });
  }
  if (hitLevel(paramText, kw) > 0) return 2;
  return 3;
}

// 匹配度打分（越大越靠前）—— 同档内比较
// 组成：命中强度（整体子串 4 / 词元全中 3 / 子序列 2）× 字段权重 + 关键词占比加成
//   字段权重：型号 10、名称 6、品牌 5、摘要 4、类别 3、单位 2、参数 1
//   加成：关键词长度 / 字段文本长度 越接近（占比越高）越贴合 → 用 0~1 小数做微调
function fieldScore(p, kw) {
  if (!p) return -1;
  const k = norm(kw);
  if (!k) return 0;
  const weighted = [
    ['model', 10, String(p.model || '')],
    ['name', 6, String(p.name || '')],
    ['brand', 5, String(p.brand || '')],
    ['summary', 4, String(p.summary || '')],
    ['category', 3, categoryName(p.categoryId) || ''],
    ['unit', 2, String(p.unit || '')]
  ];
  let best = -1;
  weighted.forEach(function (it) {
    const lvl = hitLevel(it[2], kw);
    if (lvl <= 0) return;
    // 占比加成：关键词越接近整段文本，越贴合
    const ratio = Math.min(1, k.length / Math.max(1, norm(it[2]).length));
    const sc = lvl * it[1] + ratio;
    if (sc > best) best = sc;
  });
  // 参数：逐条 label/value 算（参数权重 1）
  if (Array.isArray(p.params)) {
    p.params.forEach(function (pa) {
      if (!pa) return;
      ['label', 'value'].forEach(function (f) {
        const txt = String(pa[f] || '');
        const lvl = hitLevel(txt, kw);
        if (lvl <= 0) return;
        const ratio = Math.min(1, k.length / Math.max(1, norm(txt).length));
        const sc = lvl * 1 + ratio;
        if (sc > best) best = sc;
      });
    });
  }
  return best;
}

// 匹配度总分 = 档位权重 × 100 + 字段分（确保档位优先于分数：型号命中永远在参数命中之前）
function matchScore(p, keyword) {
  const kw = (keyword || '').trim();
  if (!kw) return 0;
  const tier = matchPriority(p, kw);
  const fs2 = fieldScore(p, kw);
  return (3 - tier) * 100 + (fs2 < 0 ? 0 : fs2);
}

// v1.6.87：快速匹配分 —— 结果与 matchScore 完全一致（只保留「整体子串 = 4 / 词元全中 = 3 / 子序列 = 2」的三档），
//   但不再对每个字段反复做 hitLevel 的完整计算：
//     · 只拼一次 model / name / brand / summary / 类别 / 单位 的小写串（存在商品对象上，商品不变就不重算）；
//     · 每个字段最多一次 indexOf（整体子串）→ 命中即最高档，直接跳过更慢的分词 / 子序列检查；
//     · 参数逐条 label/value 用同样的快速判断。
const _LOWER = (typeof WeakMap === 'function') ? new WeakMap() : null;
function _lowerOf(p) {
  if (!p) return null;
  if (!_LOWER) return null;
  let e = _LOWER.get(p);
  if (e) return e;
  e = {
    model: String(p.model || '').toLowerCase(),
    name: String(p.name || '').toLowerCase(),
    brand: String(p.brand || '').toLowerCase(),
    summary: String(p.summary || '').toLowerCase(),
    cat: String(categoryName(p.categoryId) || '').toLowerCase(),
    unit: String(p.unit || '').toLowerCase()
  };
  _LOWER.set(p, e);
  return e;
}

// 轻量命中强度（与 hitLevel 同档位，只算「一个字段」）：
//   · 整体子串 → 4；中文逐字全在 → 3；多词 AND → 3；词元全中 → 3；子序列 → 2；否则 0
//   为速度考虑：只对需要的档位判断（先子串，再逐字/词元，再次序列）。
function quickHitLevel(field, k, segs) {
  if (!field || !k) return 0;
  if (field.indexOf(k) >= 0) return 4;
  if (k.indexOf(' ') >= 0) {
    const toks = k.split(/\s+/).filter(Boolean);
    let all = true;
    for (let i = 0; i < toks.length; i++) { if (field.indexOf(toks[i]) < 0) { all = false; break; } }
    return all ? 3 : 0;
  }
  // 中文逐字（乱序）
  if (/[\u4e00-\u9fff]/.test(k)) {
    let all = true;
    for (let i = 0; i < k.length; i++) { if (field.indexOf(k[i]) < 0) { all = false; break; } }
    if (all) return 3;
  }
  // 英文数字词元全中
  if (segs && segs.length) {
    let all = true;
    for (let i = 0; i < segs.length; i++) { if (field.indexOf(segs[i]) < 0) { all = false; break; } }
    if (all) return 3;
  }
  // 子序列（按顺序、允许跳字）
  let i = 0;
  for (let j = 0; j < field.length && i < k.length; j++) { if (field[j] === k[i]) i++; }
  return i >= k.length ? 2 : 0;
}

// 快速匹配度得分（与 matchScore 完全等价，附返回档位 tier）——
//   v1.6.87：排序用这个；实现上只做一次小写拼接缓存 + 每个字段一次快速命中判断，
//   不再反复做 hitLevel 里的 tokenize / 字符串归一化。
function matchScoreFast(p, kw) {
  const k = (kw || '').trim().toLowerCase();
  if (!p || !k) return { score: 0, tier: 1 };
  const L = _lowerOf(p);
  const segs = tokenize(k);
  const model = L ? L.model : String(p.model || '').toLowerCase();
  const lvlModel = quickHitLevel(model, k, segs);
  const other = L ? (L.name + ' ' + L.brand + ' ' + L.cat + ' ' + L.summary + ' ' + L.unit)
    : [p.name, p.brand, categoryName(p.categoryId) || '', p.summary, p.unit].join(' ').toLowerCase();
  const lvlOther = quickHitLevel(other, k, segs);
  // 档位：0=型号命中 1=其他字段命中 3=未命中（参数命中另算）
  let tier = lvlModel > 0 ? 0 : (lvlOther > 0 ? 1 : 3);
  let fsBest = -1;
  // 字段分：按 matchScore 的 fieldScore 规则（型号10/名称6/品牌5/摘要4/类别3/单位2/参数1）
  const fields = [
    [10, model], [6, L ? L.name : String(p.name || '').toLowerCase()],
    [5, L ? L.brand : String(p.brand || '').toLowerCase()],
    [4, L ? L.summary : String(p.summary || '').toLowerCase()],
    [3, L ? L.cat : String(categoryName(p.categoryId) || '').toLowerCase()],
    [2, L ? L.unit : String(p.unit || '').toLowerCase()]
  ];
  for (let i = 0; i < fields.length; i++) {
    const fld = fields[i][1];
    if (!fld) continue;
    const lvl = i === 0 ? lvlModel : quickHitLevel(fld, k, segs);
    if (lvl <= 0) continue;
    const ratio = Math.min(1, k.length / Math.max(1, fld.length));
    const sc = lvl * fields[i][0] + ratio;
    if (sc > fsBest) fsBest = sc;
  }
  // 参数逐条（权重 1）
  if (Array.isArray(p.params)) {
    for (let i = 0; i < p.params.length; i++) {
      const pa = p.params[i];
      if (!pa) continue;
      const lb = String(pa.label || '').toLowerCase();
      const lv = quickHitLevel(lb, k, segs);
      if (lv > 0) { const sc = lv + Math.min(1, k.length / Math.max(1, lb.length)); if (sc > fsBest) fsBest = sc; }
      const vv0 = String(pa.value || '').toLowerCase();
      const vvy = quickHitLevel(vv0, k, segs);
      if (vvy > 0) { const sc = vvy + Math.min(1, k.length / Math.max(1, vv0.length)); if (sc > fsBest) fsBest = sc; }
    }
  }
  if (tier === 3 && fsBest >= 0) tier = 2;
  return { score: (3 - tier) * 100 + (fsBest < 0 ? 0 : fsBest), tier: tier };
}

// v1.6.88：页 diff —— 新旧两页渲染项（products 数组）里只挑「位置内容变了」的下标，
//   给调用方 setData({ 'products[i]': item })。清空搜索（从「搜索命中页」回到「默认首页」）时
//   往往大部分位置没变 → 只 setData 差异项（几十字节），不再整页 60 条重新跨线程传输。
function diffPages(oldList, newList) {
  const a = oldList || [];
  const b = newList || [];
  const out = {};
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x && y && x.id === y.id && x.sepText === y.sepText) continue;
    out[i] = y === undefined ? null : y;
  }
  return out;
}

// 命中强度（0 = 未命中；越大越强）—— 既用于 fuzzyMatch 的判定，也用于匹配度打分
// 强度阶梯：整体子串 > 多词/乱序全中 > 子序列
function hitLevel(text, keyword) {
  const t = norm(text);
  const k = norm(keyword);
  if (!k) return 0;
  if (!t) return 0;
  if (t.indexOf(k) >= 0) return 4;                 // 整体子串（最强）

  const tokens = k.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    // 多词 AND：每个词都要出现（子串）
    return tokens.every(function (tok) { return t.indexOf(tok) >= 0; }) ? 3 : 0;
  }
  // 单段：拆词元（中文逐字 / 英文数字连续块）
  if (isCJK(k)) {
    let all = true;
    for (let i = 0; i < k.length; i++) { if (t.indexOf(k[i]) < 0) { all = false; break; } }
    if (all) return 3;                              // 中文逐字（乱序也认）
  }
  // 英文/数字：拆成「字母串 / 数字串 / 单个汉字」词元，每个词元都要在目标里出现
  const segs = tokenize(k);
  if (segs.length && segs.every(function (sg) { return t.indexOf(sg) >= 0; })) return 3;
  // 子序列：关键词按顺序、允许跳字地出现在目标中
  if (subseqMatch(t, k)) return 2;
  return 0;
}

// 把关键词拆成词元：连续的字母数字为一个词元，中文单字为一个词元
function tokenize(k) {
  const out = [];
  const s = String(k || '');
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/[\u4e00-\u9fff]/.test(ch)) { out.push(ch); i++; continue; }
    if (/[a-z0-9]/.test(ch)) {
      let j = i;
      // 同类型连续：字母串 / 数字串（避免把 "10g" 当一个整体，拆成 "10"+"g"）
      const isDigit = /[0-9]/.test(ch);
      while (j < s.length && (isDigit ? /[0-9]/.test(s[j]) : /[a-z]/.test(s[j]))) j++;
      out.push(s.slice(i, j)); i = j; continue;
    }
    if (ch === ' ' ) { i++; continue; }   // 空格不参与
    i++;                                    // 其它符号（+ - . 等）忽略
  }
  return out;
}

// 子序列匹配：keyword 的每个字符按顺序出现在 text 里（允许中间夹别的字）
function subseqMatch(t, k) {
  let i = 0;
  for (let j = 0; j < t.length && i < k.length; j++) {
    if (t[j] === k[i]) i++;
  }
  return i >= k.length;
}

// ══════ v1.6.26/v1.6.27：搜索命中的优先级 + 匹配度 ══════
// 需求：型号命中优先，参数内命中排后；并按「匹配度」排序（打乱顺序/部分字也能搜到，越贴合越靠前）。
// 返回命中档位（数字越小越靠前）：
//   0 = 型号命中（model 命中）
//   1 = 名称 / 品牌 / 类别 / 摘要 / 单位 命中
//   2 = 参数（params label/value）命中
//   3 = 未命中
function matchPriority(p, keyword) {
  const kw = (keyword || '').trim();
  if (!kw) return 1;
  if (!p) return 3;
  if (hitLevel(String(p.model || ''), kw) > 0) return 0;
  const other = [p.name || '', p.brand || '', categoryName(p.categoryId) || '', p.summary || '', p.unit || ''].join(' ');
  if (hitLevel(other, kw) > 0) return 1;
  let paramText = '';
  if (Array.isArray(p.params)) {
    p.params.forEach(function (pa) { if (pa) { if (pa.label) paramText += ' ' + pa.label; if (pa.value) paramText += ' ' + pa.value; } });
  }
  if (hitLevel(paramText, kw) > 0) return 2;
  return 3;
}

// 匹配度打分（越大越靠前）—— 同档内比较
// 组成：命中强度（整体子串 4 / 词元全中 3 / 子序列 2）× 字段权重 + 关键词占比加成
//   字段权重：型号 10、名称 6、品牌 5、摘要 4、类别 3、单位 2、参数 1
//   加成：关键词长度 / 字段文本长度 越接近（占比越高）越贴合 → 用 0~1 小数做微调
function fieldScore(p, kw) {
  if (!p) return -1;
  const k = norm(kw);
  if (!k) return 0;
  const weighted = [
    ['model', 10, String(p.model || '')],
    ['name', 6, String(p.name || '')],
    ['brand', 5, String(p.brand || '')],
    ['summary', 4, String(p.summary || '')],
    ['category', 3, categoryName(p.categoryId) || ''],
    ['unit', 2, String(p.unit || '')]
  ];
  let best = -1;
  weighted.forEach(function (it) {
    const lvl = hitLevel(it[2], kw);
    if (lvl <= 0) return;
    // 占比加成：关键词越接近整段文本，越贴合
    const ratio = Math.min(1, k.length / Math.max(1, norm(it[2]).length));
    const sc = lvl * it[1] + ratio;
    if (sc > best) best = sc;
  });
  // 参数：逐条 label/value 算（参数权重 1）
  if (Array.isArray(p.params)) {
    p.params.forEach(function (pa) {
      if (!pa) return;
      ['label', 'value'].forEach(function (f) {
        const txt = String(pa[f] || '');
        const lvl = hitLevel(txt, kw);
        if (lvl <= 0) return;
        const ratio = Math.min(1, k.length / Math.max(1, norm(txt).length));
        const sc = lvl * 1 + ratio;
        if (sc > best) best = sc;
      });
    });
  }
  return best;
}

// 按「命中档位 + 匹配度」稳定排序：型号命中在前，同档内越贴合越靠前，同分保持原顺序
function sortByMatchPriority(list, keyword) {
  const kw = (keyword || '').trim();
  if (!kw) return list || [];
  const src = list || [];
  // 用 index 做同分/稳定的第二排序键（不依赖引擎稳定性）
  const idx = {};
  src.forEach(function (p, i) { idx[p.id] = i; });
  return src.slice().sort(function (a, b) {
    const sa = matchScore(a, kw), sb = matchScore(b, kw);
    if (sb !== sa) return sb - sa;
    return (idx[a.id] || 0) - (idx[b.id] || 0);
  });
}

module.exports = { buildSearchText, fuzzyMatch, hitLevel, matchPriority, fieldScore, matchScore, matchScoreFast, sortByMatchPriority, categoryName, searchSorted, filterHit, fastFilter, topSorted, topFromMemo, pageSorted, diffPages };
