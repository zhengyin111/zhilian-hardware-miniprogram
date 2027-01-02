// components/tab-ai/tab-ai.js —— AI 配单视图（v1.6.2：dock 新增「AI 配单」栏，位于购物车与产品之间）
// 逻辑原样迁自 pages/ai/ai.js（单页面四栏：产品 / AI配单 / 购物车 / 我的 同处 pages/index/index 内显隐切换）。
const tabComponent = require('../../utils/tab-component');
const ai = require('../../services/ai');
const cart = require('../../utils/cart');
const { callFunction } = require('../../utils/cloud');
const tabTransition = require('../../utils/tab-transition');
const { waitReady } = require('../../utils/auth');

// v1.6.153：★ 思考流水「分批」的展示口径（纯函数，便于维护与测试）
//   后端 thinkLog: [{id, kind, title, text, tools[], status}] →
//   前端每批：{ id, title, summary(一句话概括), text(展开看思考原文), tools(最多3条概括), status, open }
//   自动展开「当前批」（status=running 的最后一 批 / 或最后一批），其余自动折叠。
function batchSummaryOf(b) {
  if (!b) return '';
  const t = String(b.text || '').replace(/\s+/g, ' ').trim();
  if (t) {
    // v1.6.153：取「完整的开头句子」当概括 —— 找到第一个句末标点，取到那里为止（太短就继续到第二句）
    let end = -1;
    const m = t.match(/[。！？!?]/);
    if (m && m.index >= 10) end = m.index;
    else if (m && m.index >= 0) { const m2 = t.slice(m.index + 1).match(/[。！？!?]/); if (m2) end = m.index + 1 + m2.index; }
    let sent = (end >= 0 ? t.slice(0, end + 1) : t).trim();
    if (sent.length > 56) sent = sent.slice(0, 56) + '…';
    return sent;
  }
  // 没思考原文的批（比如只有查库动作）→ 用第一条工具概括兜底
  const tools = Array.isArray(b.tools) ? b.tools : [];
  if (tools.length) return '查了 ' + tools.length + ' 项：' + tools.slice(0, 2).join('、') + (tools.length > 2 ? ' …' : '');
  return '';
}
// v1.6.153：按这批实际内容起一个「在解决什么事」的短标题（不靠模型，稳定）：
//   有查库 → 查商品库；思考里提到方案/规划 → 设计方案；提到核对/对比 → 核对选型；否则 分析需求。
function batchTitleOf(b, i) {
  const given = String((b && b.title) || '').trim();
  const t = String((b && b.text) || '');
  // 后端给的 '分析需求' 是占位标题，一律按内容重算；非占位的自定义标题保留
  if (given && given.indexOf('分析') < 0 && given.indexOf('思考') < 0) return given.slice(0, 12);
  const tools = Array.isArray(b && b.tools) ? b.tools : [];
  if (/核对|对比|比较|选型|备选/.test(t)) return '核对选型';
  if (tools.length >= 2 && t.length < 30) return '查商品库';
  if (/方案|规划|拓扑|设计|拆解/.test(t)) return '设计方案';
  if ((tools.length && t.length < 20) || (/查|搜索|找/.test(t) && /型号|商品|库|价格/.test(t))) return '查商品库';
  if (/清单|总结|最后|整理|输出/.test(t)) return '整理方案';
  if (t.length < 60) return '理解需求';
  if (i === 0) return '理解需求';
  return '继续思考';
}
function normalizeLiveBatches(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  return raw.map(function (b, i) {
    const o = {
      id: String((b && b.id) || ('b' + i)),
      text: String((b && b.text) || '').slice(0, 4000),
      tools: Array.isArray(b && b.tools) ? b.tools.slice(0, 3).map(function (x) { return String(x || '').slice(0, 40); }) : [],
      status: (b && b.status) || 'running'
    };
    o.title = batchTitleOf(b, i);
    o.summary = batchSummaryOf({ ...b, ...o });
    return o;
  });
}


const { categoryName } = require('../../utils/search');

let _msgId = 1;
function nextId() { return _msgId++; }

// v1.6.9：聊天记录持久化 —— 之前只存在组件 data 里，重新进小程序（冷启动 / 页面重载）就清空。
// v1.6.49：升级为「多会话」——每条对话一个会话（conv），「AI配单」= 新对话，「历史配单」= 历史会话列表。
// 存储结构：ai.chatConvs = JSON.stringify({ cur:'c3', list:[{id,title,time,msgs:[...]}] })；旧单会话 ai.chatMessages 自动迁移为第一条历史。
const MSG_KEY = 'ai.chatMessages';
const CONV_KEY = 'ai.chatConvs';
const MSG_MAX = 30;
const CONV_MAX = 30;
// v1.8.39：本地历史「一直留存」—— 本地只按设备容量设一个很高的上限（1000 条）防存储爆掉，
//   不再每次写盘 slice(-30)；30 条只用于「云端同步 / 多端拉取」（见 CONV_CLOUD_MAX）；
//   想精简请在「通用设置 → 历史配单」按时间清理（10/30/60/90/180/365 天以前）。
const CONV_LOCAL_MAX = 1000;
const CONV_CLOUD_MAX = 30;
function convId() { return 'c' + Date.now() + '_' + Math.floor(Math.random() * 1000); }
function slimMsgs(messages) {
  return (messages || []).slice(-MSG_MAX).map(function (m) {
    return {
      id: m.id, role: m.role,
      text: String(m.text || '').slice(0, 4000),
      files: (m.files || []).map(function (f) { return { name: f.name || '', kind: f.kind || '', fileID: f.fileID || '', thumb: f.thumb || '', path: f.path || '' }; }),
      items: m.items || [], kbSources: m.kbSources || [],
      steps: (m.steps || []).slice(-30), thinking: String(m.thinking || '').slice(0, 6000),
      modelSource: m.modelSource || '', modelName: m.modelName || '', modelLabel: m.modelLabel || '',
      costMs: m.costMs || 0, costText: m.costText || '', followUps: m.followUps || [],
      // v1.6.156：配单思路 / 备选 / 分批思考（回看、导出表格都要用）
      strategy: String(m.strategy || '').slice(0, 2000),
      alternatives: Array.isArray(m.alternatives) ? m.alternatives.slice(0, 12) : [],
      batches: Array.isArray(m.batches) ? m.batches.slice(-16).map(function (b) { return Object.assign({}, b, { open: false }); }) : [],
      // v1.8.5：备选替换结果必须跨会话保留，否则重进会话清单/产物会回退到首次推荐
      swaps: Array.isArray(m.swaps) ? m.swaps.slice(0, 12) : [],
      exported: m.exported || null,
      // v1.8.126：原表增补交付物要跨会话保留原件信息（否则重进会话后点文件找不到原表）
      origFile: m.origFile || null,
      notice: String(m.notice || '').slice(0, 600),
      // v1.8.7：待人工确认的知识沉淀候选必须跨会话保留，重进会话仍可确认/忽略
      kbPending: m.kbPending && m.kbPending.id ? {
        id: String(m.kbPending.id), status: String(m.kbPending.status || 'pending'),
        scopeName: String(m.kbPending.scopeName || ''), title: String(m.kbPending.title || '').slice(0, 80),
        principle: String(m.kbPending.principle || '').slice(0, 400),
        fromModel: String(m.kbPending.fromModel || ''), toModel: String(m.kbPending.toModel || ''),
        canReview: m.kbPending.canReview !== false,
        pushedToLabel: String(m.kbPending.pushedToLabel || '管理员')
      } : null
    };
  });
}

// ── v1.6.62：回答正文用 rich-text 渲染，支持长按「部分选中 + 复制」 ──
// 小程序 <text user-select> 只能整段选中且各端表现不稳；rich-text 原生支持长按选择任意片段再点「复制」，
// 同时保留段落换行与代码块样式。
// v1.8.4：行内 Markdown 加粗 **...** → <strong style="font-weight:700">，避免星号原样露出
function inlineNodes(s) {
  const out = [];
  const re = /\*\*([^*\n]+)\*\*/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ type: 'text', text: s.slice(last, m.index) });
    out.push({ name: 'strong', attrs: { style: 'font-weight:700;' }, children: [{ type: 'text', text: m[1] }] });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ type: 'text', text: s.slice(last) });
  return out.length ? out : [{ type: 'text', text: '' }];
}
// ── v1.8.59：Markdown 表格 → rich-text 节点 ──
// 技能交付物（技术偏离表 / 覆盖核对表 / 合规预检…）都是 Markdown 表格；原来 buildRichNodes 只认
//   段落与代码块，表格变成一整段带「|」的竖线文字，读不了。这里把「表头行 + 分隔行（|---|:--:|）+ 数据行」
//   解析成 table/tr/th/td（包在 .ai-rt-table-wrap 里可横向滚动）。
//   🚨 rich-text 的 attrs.class 在部分基础库不生效，所以统一用 attrs.style 内联样式兜底。
const RT_TABLE_STYLE = 'border-collapse:collapse;width:100%;font-size:24rpx;';
const RT_TH_STYLE = 'padding:10rpx 12rpx;border:1rpx solid #E5E7EB;background:#F3F4F6;font-weight:600;font-size:24rpx;color:#18191C;white-space:nowrap;';
const RT_TD_STYLE = 'padding:10rpx 12rpx;border:1rpx solid #E5E7EB;font-size:24rpx;color:#374151;vertical-align:top;';
const RT_WRAP_STYLE = 'width:100%;overflow-x:auto;margin:8rpx 0 14rpx;';
function splitMdRow(line) {
  let s = String(line || '').trim();
  // 去掉首尾竖线后按「未被反斜杠转义」的竖线切分
  s = s.replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
function isMdTableSep(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(String(line || ''));
}
// 把一段纯文本（不含代码块）里的 Markdown 表格解析成 rich-text 节点；非表格行仍按段落处理
function buildRichNodesWithTables(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let i = 0;
  let buf = [];
  const flushP = function () {
    if (!buf.length) return;
    const t = buf.join('\n');
    if (t.trim()) out.push({ name: 'p', attrs: { class: 'ai-rt-p', style: 'margin:0 0 8rpx;white-space:pre-wrap;word-break:break-all;' }, children: inlineNodes(t) });
    buf = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    // 表格判定：当前行含 |，下一行是分隔行
    if (/\|/.test(line) && i + 1 < lines.length && isMdTableSep(lines[i + 1])) {
      flushP();
      const header = splitMdRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /\|/.test(lines[i]) && !isMdTableSep(lines[i])) { rows.push(splitMdRow(lines[i])); i++; }
      const trs = [];
      trs.push({ name: 'tr', attrs: { style: 'background:#F3F4F6;' }, children: header.map(function (h) { return { name: 'th', attrs: { style: RT_TH_STYLE }, children: inlineNodes(h) }; }) });
      rows.forEach(function (r) {
        // 列数对齐表头（多截少补），避免表格错位
        const cells = [];
        for (let c = 0; c < header.length; c++) cells.push(r[c] == null ? '' : String(r[c]));
        trs.push({ name: 'tr', attrs: {}, children: cells.map(function (v) { return { name: 'td', attrs: { style: RT_TD_STYLE }, children: inlineNodes(v) }; }) });
      });
      out.push({ name: 'table', attrs: { style: RT_TABLE_STYLE, border: '1', cellspacing: '0', cellpadding: '0' }, children: trs });
      continue;
    }
    buf.push(line);
    i++;
  }
  flushP();
  return out;
}
function buildRichNodes(text) {
  const s = String(text || '');
  if (!s) return [];
  const out = [];
  const re = /```([\s\S]*?)```/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push.apply(out, buildRichNodesWithTables(s.slice(last, m.index)));
    out.push({ name: 'pre', attrs: { class: 'ai-rt-code', style: 'margin:8rpx 0;padding:14rpx 16rpx;border-radius:8rpx;background:#F3F4F6;overflow-x:auto;' }, children: [{ name: 'code', attrs: { class: 'ai-rt-code-in', style: 'font-size:24rpx;line-height:1.5;white-space:pre-wrap;word-break:break-all;' }, children: [{ type: 'text', text: m[1].replace(/^\n/, '') }] }] });
    last = re.lastIndex;
  }
  if (last < s.length) out.push.apply(out, buildRichNodesWithTables(s.slice(last)));
  return out;
}
// ── v1.8.59：技能交付物里的 Markdown 表格 → 导出用 sheet 数据（P1）──
// 从 AI 回复文本里抽出所有 Markdown 表格（表头 + 数据行），供「导出表格」生成 xlsx。
//   返回 [{ title, rows: [[{v}...]], cols:[{wch}...] }]，title 取表格上方的「## 标题」或「【表名】」，
//   没有就用「表格N」；rows 已去掉分隔行。
function extractMdTables(text) {
  const lines = String(text || '').split(/\r?\n/);
  const tables = [];
  let i = 0;
  let lastTitle = '';
  while (i < lines.length) {
    const line = lines[i];
    // 记录「表格上方最近的标题」：## xxx / ### xxx / 【xxx】
    const mTitle = line.match(/^\s*(?:#{1,4}\s*(.+?)\s*$|【\s*(.+?)\s*】\s*$)/);
    if (mTitle) lastTitle = String(mTitle[1] || mTitle[2] || '').trim().slice(0, 40);
    if (/\|/.test(line) && i + 1 < lines.length && isMdTableSep(lines[i + 1])) {
      const header = splitMdRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /\|/.test(lines[i]) && !isMdTableSep(lines[i])) { rows.push(splitMdRow(lines[i])); i++; }
      const wch = header.map(function (h) { return Math.max(10, Math.min(40, String(h || '').length * 2 + 6)); });
      const all = [header].concat(rows);
      tables.push({
        title: (lastTitle || ('表格' + (tables.length + 1))).slice(0, 40),
        cols: wch.map(function (w) { return { wch: w }; }),
        rows: all.map(function (r, ri) {
          const cells = [];
          for (let c = 0; c < header.length; c++) {
            const v = r[c] == null ? '' : String(r[c]).replace(/^\\+|\\+$/g, '').trim();
            cells.push({ v: v, s: ri === 0 ? 'head' : '' });
          }
          return cells;
        })
      });
      lastTitle = '';
      continue;
    }
    i++;
  }
  return tables;
}
// v1.8.4：把开头的「**结论：...**」/「结论：...」抽出来单独做成结论卡，与下方分析说明分层
function extractConclusion(text) {
  const s = String(text || '');
  let m = s.match(/^\s*\*\*结论[:：]\s*([^\n]*?)\*\*\s*(?:\r?\n|$)/);
  let conclusion = m ? String(m[1]).trim() : '';
  let rest = m ? s.slice(m.index + m[0].length) : s;
  if (!conclusion) {
    m = s.match(/^\s*\*\*结论\*\*\s*[:：]\s*([^\n]+)(?:\r?\n|$)/);
    if (m) { conclusion = String(m[1]).trim(); rest = s.slice(m.index + m[0].length); }
  }
  if (!conclusion) {
    m = s.match(/^\s*结论[:：]\s*([^\n]+)(?:\r?\n|$)/);
    if (m) { conclusion = String(m[1]).trim(); rest = s.slice(m.index + m[0].length); }
  }
  return { conclusion: conclusion, body: String(rest || '').replace(/^\s*\r?\n+/, '') };
}
// v1.6.132：★ 回答「实际有什么产物就列什么」—— 不强行塞 表格/文档/PDF/演示 四项。
//   目前只有配单清单（items）才对应一个可交付产物「📊 表格」；纯知识问答没有产物 → 不显示「全部产物」。
//   以后要加新的真实产物，只需在这里按消息内容往数组里 push 一项（act 对应组件方法名）。
function artifactsOf(m) {
  const out = [];
  if (m && m.role === 'assistant' && Array.isArray(m.items) && m.items.length) {
    // v1.6.157：产物列表显示「文件名 + 格式」（如 配单清单_1735….xlsx / XLSX），不再只是「表格」两个字
    const ex = m.exported || null;
    const name = (ex && ex.name) ? String(ex.name) : '配单清单.xlsx';
    out.push({ act: 'exportItems', name: name, ext: 'XLSX', label: name });
  }
  // v1.8.59：技能交付物（技术偏离表/覆盖核对表/合规预检…）里的 Markdown 表格 → 也能导出 xlsx
  if (m && m.role === 'assistant' && !(Array.isArray(m.items) && m.items.length) && m.text) {
    const tb = extractMdTables(m.text);
    if (tb.length) {
      const ex2 = m.exportedSkill || null;
      const name2 = (ex2 && ex2.name) ? String(ex2.name) : ('技能交付表格_' + tb.length + '张.xlsx');
      out.push({ act: 'exportSkillTables', name: name2, ext: 'XLSX', label: name2 });
    }
  }
  return out;
}
// v1.8.126：本轮是否带了「原表」（用户上传的 xlsx/csv 原件，或追问沿用的上轮原表）——
//   有原表且没要求「另出一张」时，本轮交付物必须是「原表 + 我们的列」（不是另生成一张新清单）。
function origTableOf(files) {
  const arr = Array.isArray(files) ? files : [];
  for (let i = 0; i < arr.length; i++) {
    const f = arr[i];
    if (f && /\.(xlsx?|csv)$/i.test(f.name || '') && (f.path || f.fileID)) return f;
  }
  return null;
}
function isSeparateAskText(text) {
  return /(另出一张|另外出一张|另出一份|另外出一份|单独出一张|单独出一份|单独成表|另起一张|新出一张|新做一张|拆开|只列我们|只要我们的|不要原表|重新生成一张)/.test(String(text || ''));
}
function mergedNameOf(name) {
  const n = String(name || '原表.xlsx').trim() || '原表.xlsx';
  return n.replace(/\.(xlsx?|csv)$/i, '') + '_已增补我们的型号.xlsx';
}
// v1.8.59：把技能回复里的 Markdown 表格生成 .xlsx（每张表一个 sheet；表名 = 表格上方标题）
function buildSkillTablesXlsx(msg) {
  const tables = extractMdTables(msg && msg.text);
  if (!tables.length) return null;
  let XL = null;
  try { XL = require('../../utils/xlsx-lite.js'); } catch (err) { XL = null; }
  if (!XL || typeof XL.buildSheets !== 'function') return null;
  const used = {};
  const sheets = tables.slice(0, 12).map(function (t, i) {
    let nm = String(t.title || ('表格' + (i + 1))).replace(/[\[\]\\/:*?"<>|]/g, '').slice(0, 28) || ('表格' + (i + 1));
    if (used[nm]) nm = (nm + '_' + (i + 1)).slice(0, 28);
    used[nm] = 1;
    return { name: nm, cols: t.cols, heights: { 0: 26 }, rows: t.rows };
  });
  const b64 = XL.buildSheets({ sheets: sheets });
  if (!b64) return null;
  const fn = '技能交付表格_' + tables.length + '张_' + Date.now() + '.xlsx';
  const path = wx.env.USER_DATA_PATH + '/' + fn;
  wx.getFileSystemManager().writeFileSync(path, b64, 'base64');
  return { path: path, name: fn };
}
// v1.6.133 / v1.6.135：清单项「类别」文本 —— 优先云端随清单下发的中文 categoryName，
//   其次 category / categoryId 过本地缓存映射；兼容历史会话直接落了 cat_xxx 的情况，绝不把 id 当类别显示。
function itemCategoryText(it) {
  if (!it) return '';
  const raw = String(it.categoryName || it.category || it.categoryId || '').trim();
  if (!raw) return '';
  const mapped = categoryName(raw);
  return mapped || (/^cat_/.test(raw) ? '' : raw);
}
function attachRich(msgs) {
  return (msgs || []).map(function (m) {
    const patch = {};
    if (m && m.role === 'assistant' && m.text) {
      const ex = extractConclusion(m.text);
      patch.conclusion = ex.conclusion;
      patch.conclusionNodes = ex.conclusion ? buildRichNodes(ex.conclusion) : [];
      patch.richNodes = buildRichNodes(ex.body || m.text);
    }
    if (m && m.role === 'assistant') patch.artifacts = artifactsOf(m);
    if (m && m.role === 'assistant' && m.strategy && m.showStrategy === undefined) patch.showStrategy = false;
    if (m && m.role === 'assistant' && Array.isArray(m.alternatives) && m.alternatives.length && m.showAlts === undefined) patch.showAlts = false;
    // v1.6.133：新回答 / 历史会话统一补「类别」与拍平后的「参数」文本，供表格、详情弹层、导出共用
    if (m && m.role === 'assistant' && Array.isArray(m.items) && m.items.length) {
      patch.items = m.items.map(function (it) {
        const cat = itemCategoryText(it);
        const ps = itemParamText(it);
        if (!cat && !ps) return it;
        return Object.assign({}, it, { category: cat, paramsText: ps });
      });
    }
    return Object.keys(patch).length ? Object.assign({}, m, patch) : m;
  });
}
function loadConvs() {
  let list = [];
  let cur = '';
  try {
    const raw = wx.getStorageSync(CONV_KEY);
    if (raw) {
      const o = JSON.parse(raw);
      if (o && Array.isArray(o.list)) { list = o.list; cur = o.cur || ''; }
    }
  } catch (e) { list = []; cur = ''; }
  if (!list.length) {
    // 旧版兼容：把 ai.chatMessages 的单会话迁成第一条历史
    const saved = restoreMessages();
    if (saved.length) {
      const id = convId();
      list = [{ id: id, title: titleOf(saved), time: Date.now(), msgs: saved }];
      cur = id;
      try { wx.setStorageSync(CONV_KEY, JSON.stringify({ cur: cur, list: list })); wx.removeStorageSync(MSG_KEY); } catch (e) { /* 忽略 */ }
    }
  }
  return { list: list, cur: cur };
}
function saveConvs(list, cur) {
  // v1.8.86：★ 本地存储有 1MB 上限 —— 以前 1000 条整包 JSON 一次写入，超过 1MB 直接抛错（「存储空间不足」），
  //   而且失败后整份会话没落盘 → 重进后答案消失。现在：
  //   ① 正常路径写「精简版」（当前会话保留完整 content；其余会话只留元信息 + 前 2 条消息）
  //   ② 写失败就逐级瘦身重试（缩短 thinking/steps/text → 丢最老会话 → 至少保住当前会话 5 条消息）
  //   ③ 只把存储资源耗尽（errCode 10 / exceed）才提示；其它异常不动不报
  const all = (list || []).slice(-CONV_LOCAL_MAX);
  const curId = cur || '';
  // v1.8.102：★ curId 为空 = 空白新对话（还没发第一条）→ 不要用空串覆盖存储里的 cur，
  //   否则 onShow/重进时 loadConvs().cur 为空，当前会话丢失（用户实证：新会话→选文件→回来变历史会话）
  const prevCur = (function () { try { return (loadConvs().cur) || ''; } catch (e) { return ''; } })();
  const storedCur = curId || prevCur;
  const trySet = function (obj) {
    const json = JSON.stringify(obj);
    try { wx.setStorageSync(CONV_KEY, json); return true; } catch (e) {
      const msg = String((e && (e.errMsg || e.message)) || '');
      const code = Number((e && e.errCode) || e && e.errno || 0);
      if (/exceed|limit|size|quota|10/i.test(msg) || code === 10 || code === 10001) return false;
      return false;
    }
  };
  // 瘦身档位：0=精简(其余会话 2 条) 1=切掉 thinking 2=丢最老/缩到 20 条 3=只保当前 8 条 4=当前 3 条
  let ok = false, saved = false;
  try {
    // 精简版：非当前会话只留前 2 条消息（title/time 保留），当前会话全量
    const slimNonCur = function (c) {
      if (c.id === curId) return c;
      return Object.assign({}, c, { msgs: (c.msgs || []).slice(0, 2) });
    };
    const compact = all.slice(-200).map(slimNonCur);
    ok = trySet({ cur: storedCur, list: compact });
    if (!ok) {
      // 档 1：去掉思考原文（thinking 是最大头）
      const l1 = compact.map(function (c) { return Object.assign({}, c, { msgs: (c.msgs || []).map(function (m) { return Object.assign({}, m, { thinking: '', steps: (m.steps || []).slice(-12) }); }) }); });
      ok = trySet({ cur: storedCur, list: l1 });
    }
    if (!ok) {
      // 档 2：会话只留最近 20 条（且非当前只留 1 条）
      const l2 = all.slice(-20).map(function (c) { return Object.assign({}, c, { msgs: (c.msgs || []).slice(c.id === curId ? -10 : -1) }); });
      ok = trySet({ cur: storedCur, list: l2 });
    }
    if (!ok) {
      // 档 3：只保当前会话 5 条
      const curHit = all.slice().reverse().find(function (c) { return c.id === curId; }) || all[all.length - 1];
      const l3 = curHit ? [Object.assign({}, curHit, { msgs: (curHit.msgs || []).slice(-5) })] : [];
      ok = trySet({ cur: storedCur, list: l3 });
    }
    saved = ok;
  } catch (eS) { saved = false; }
  if (!saved) {
    // 真存不下：提示用户，但不再把整条会话丢掉（内存里还在），并尝试静默清掉旧 blob 键
    try { wx.showToast({ title: '本地存储空间不足，聊天记录未保存，请到「通用设置→历史配单」清理旧记录', icon: 'none', duration: 2800 }); } catch (eT) {}
  }
  // v1.8.17：本地一有变化就推到云端（节流合并）
  try { pushConvsToCloud(all); } catch (e2) {}
}
// v1.8.17：历史配单云端同步 —— 每个设备上的本地会话同时推一份到云端（换设备也能看到；每用户最多 30 条）
let _cloudPushTimer = null;
let _cloudPushLast = 0;
// v1.8.39：推送云端只推「最近 30 条（按时间排序）」—— 本地可留存上千条，云端只保存最近 30 条供多端拉取
function pushConvsToCloud(list) {
  try {
    const arr = (list || []).filter(function (c) { return c && c.id && Array.isArray(c.msgs) && c.msgs.length; })
      .sort(function (a, b) { return (Number(a.time) || 0) - (Number(b.time) || 0); }).slice(-CONV_CLOUD_MAX);
    if (!arr.length) return;
    // 节流：2 秒内只推一次（连续持久化只发最后一份）
    if (_cloudPushTimer) clearTimeout(_cloudPushTimer);
    _cloudPushTimer = setTimeout(function () {
      _cloudPushTimer = null;
      if (Date.now() - _cloudPushLast < 2000) return;
      _cloudPushLast = Date.now();
      const payload = arr.map(function (c) {
        return { id: c.id, title: c.title || '', time: c.time || 0, msgs: (c.msgs || []).slice(-40) };
      }).filter(function (c) { return c.id && c.msgs.length; });
      if (!payload.length) return;
      try { Promise.resolve(ai.histPush(payload)).catch(function () {}); } catch (e) {}
    }, 600);
  } catch (e) {}
}
// v1.8.17：用户主动清空本地历史/删除会话时，也要把云端对应会话删掉（避免换设备又冒出来）
// v1.8.39：删云端改为「按 id 删除」（云端 histDelete）—— 不再用「整份推送覆盖」，避免把云端别的设备刚写的记录冲掉
function deleteCloudConv(ids) {
  try {
    const arr = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!arr.length) return;
    if (typeof ai.histDelete === 'function') { Promise.resolve(ai.histDelete(arr)).catch(function () {}); return; }
    // 兼容旧版云函数：整份覆盖
    const c = loadConvs();
    const keep = (c.list || []).filter(function (x) { return arr.indexOf(x.id) < 0; });
    const payload = keep.slice(-CONV_CLOUD_MAX).map(function (x) { return { id: x.id, title: x.title || '', time: x.time || 0, msgs: (x.msgs || []).slice(-40) }; }).filter(function (x) { return x.id && x.msgs.length; });
    try { Promise.resolve(ai.histPush(payload)).catch(function () {}); } catch (e) {}
  } catch (e) {}
}
// 会话标题：取第一条用户消息前 18 个字
function titleOf(msgs) {
  const u = (msgs || []).find(function (m) { return m && m.role === 'user' && (m.text || '').trim(); });
  const t = u ? String(u.text).trim().replace(/\s+/g, ' ') : '';
  return t ? (t.length > 18 ? t.slice(0, 18) + '…' : t) : '新对话';
}
function timeText(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  const now = new Date();
  const hm = p(d.getHours()) + ':' + p(d.getMinutes());
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return '今天 ' + hm;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
}
// 兼容旧调用：把当前会话消息写成列表里的最后一条会话记录
// v1.8.17：云端历史拉回来与本机合并 —— 同 id 取 time 较新的；本机独有的保留；合计仍截 30 条
// v1.8.39：★ 合并规则改为「本地全留 + 云端只补最近 30 条」——
//   本机原有的历史一条不删（本地长期留存）；云端最多补最近 CONV_CLOUD_MAX 条；
//   之前每次合并都 slice(-30) 会把本地第 31 条起直接丢掉，这是「换个设备/同步一次就少历史」的根因。
function mergeCloudConvs(localList, cloudList) {
  const byId = {};
  const order = [];
  function put(c, prefer) {
    if (!c || !c.id) return;
    const cur = byId[c.id];
    if (!cur) { byId[c.id] = c; order.push(c.id); return; }
    const tNew = Number(c.time) || 0, tOld = Number(cur.time) || 0;
    if (prefer === 'cloud' ? tNew >= tOld : tNew > tOld) byId[c.id] = c;
  }
  (cloudList || []).forEach(function (c) { put(c, 'cloud'); });
  (localList || []).forEach(function (c) { put(c, 'local'); });
  const merged = order.map(function (id) { return byId[id]; }).filter(function (c) { return c && Array.isArray(c.msgs) && c.msgs.length; });
  merged.sort(function (a, b) { return (Number(a.time) || 0) - (Number(b.time) || 0); });
  return merged.slice(-CONV_LOCAL_MAX);
}
async function pullConvsFromCloud() {
  try {
    if (typeof ai.histList !== 'function') return;
    const r = await ai.histList(CONV_CLOUD_MAX);
    if (!r || !r.success || !Array.isArray(r.list) || !r.list.length) return null;
    const cur = loadConvs();
    const merged = mergeCloudConvs(cur.list, r.list);
    let curOk = cur.cur;
    // v1.8.103：★ 空白新对话（currentConvId 为空 / pendingFiles 有待发文件）时不回填历史会话 ——
    //   之前 curOk 不在 merged 里就取「最后一条历史」，等于把用户刚开的新对话切回历史（用户实证：选文件回来跳历史）
    // v1.8.103-fix：只有「确定是空白新对话」时才清空 cur ——
    //   条件 = 没在看的会话（currentConvId === ''）且 存储里原来的 cur 也指向某个历史会话（有内容）
    //   → 说明是新开的空白对话（不是在等加载）；否则保留 cur，避免把正常会话的当前指针弄丢
    if (currentConvId === '' && curOk && curOk !== '') {
      // 新开空白对话（内存里没有 currentConvId，但存储里 cur 还是旧历史）→ 不该把 cur 指回历史
      curOk = '';
    } else if (!merged.some(function (c) { return c.id === curOk; })) {
      curOk = (currentConvId && merged.some(function (c) { return c.id === currentConvId; })) ? currentConvId : (cur.cur || '');
    }
    saveConvs(merged, curOk);
    return { list: merged, cur: curOk };
  } catch (e) { return null; }
}
function persistMessages(messages) {
  const cur = loadConvs();
  const msgs = slimMsgs(messages);
  if (!msgs.length) return;
  let hit = false;
  const list = cur.list.map(function (c) { if (c.id === currentConvId) { hit = true; return Object.assign({}, c, { msgs: msgs, title: titleOf(msgs), time: Date.now() }); } return c; });
  if (!hit) {
    let id = currentConvId;
    if (!id) {
      id = convId(); currentConvId = id; cur.cur = id;
      list.push({ id: id, title: titleOf(msgs), time: Date.now(), msgs: msgs });
    } else {
      list.push({ id: id, title: titleOf(msgs), time: Date.now(), msgs: msgs });
    }
  }
  saveConvs(list, cur.cur || currentConvId);
}
// v1.6.9：恢复上次的聊天记录（重新进小程序不再丢）；v1.6.49 恢复的是「当前会话」
function restoreMessages() {
  try {
    const raw = wx.getStorageSync(MSG_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    // 兼容 arr 也可能是 { list, cur } 整体（旧版只存消息数组，这里只处理消息数组）
    if (arr.length && arr[0] && Array.isArray(arr[0].msgs)) return [];
    let maxId = 0;
    arr.forEach(function (m) { if (m && Number(m.id) > maxId) maxId = Number(m.id); });
    if (maxId >= _msgId) _msgId = maxId + 1;
    return arr;
  } catch (e) { return []; }
}
// v1.6.49：记录当前会话 id（非响应式模块变量，persistMessages 用）
let currentConvId = '';

// ── v1.6.61：会话状态存取（支持「思考中打开历史看另一条会话」）──
// 每个会话的消息 / 思考态 / 结果都落在 ai.chatConvs 里；当前界面只是其中一个会话的视图。
// 切走再切回不会丢「正在思考」的会话：轮询仍会跑，结果写回它自己的会话记录。
function persistConv(cid, msgs, extra) {
  if (!cid) return;
  const cur = loadConvs();
  const list = cur.list.map(function (c) {
    if (c.id !== cid) return c;
    return Object.assign({}, c, { msgs: msgs || c.msgs || [], title: titleOf(msgs || c.msgs || []), time: Date.now() }, extra || {});
  });
  saveConvs(list, cur.cur || cid);
}
function convOf(cid) {
  const cur = loadConvs();
  return cur.list.find(function (c) { return c.id === cid; }) || null;
}
// 会话里是否有「还没回完的提问」（最后一条是 user 且没有对应 assistant）——
// 仅用于调试/统计；「思考中」判定以本进程后台登记（_bgThinking）为准，见 _refreshHist。
function isPendingConv(c) {
  const ms = (c && c.msgs) || [];
  if (!ms.length) return false;
  for (let i = ms.length - 1; i >= 0; i--) {
    if (ms[i].role === 'assistant') return false;
    if (ms[i].role === 'user') return true;
  }
  return false;
}
// 搜索匹配：标题 + 用户/AI 正文，忽略大小写与空白；关键词可多词（任一命中）
function convHit(c, kw) {
  const q = String(kw || '').trim().toLowerCase();
  if (!q) return false;
  const terms = q.split(/\s+/).filter(Boolean);
  if (!terms.length) return false;
  const hay = ((c.title || '') + ' ' + (c.msgs || []).map(function (m) { return (m && m.text) || ''; }).join(' ')).toLowerCase();
  return terms.every(function (t) { return hay.indexOf(t) >= 0; });
}
// 联想候选：从会话标题 / 用户消息里抽包含关键词的片段（去重、最多 6 个）
function convSuggest(list, kw) {
  const q = String(kw || '').trim().toLowerCase();
  if (!q) return [];
  const out = [];
  const push = function (s) {
    const v = String(s || '').trim();
    if (!v || v.length < 2) return;
    if (out.some(function (x) { return x.toLowerCase() === v.toLowerCase(); })) return;
    if (out.length < 6) out.push(v);
  };
  (list || []).forEach(function (c) {
    const t = String(c.title || '');
    if (t && t.toLowerCase().indexOf(q) >= 0 && t.length <= 18) push(t);
    (c.msgs || []).forEach(function (m) {
      if (!m || m.role !== 'user') return;
      const txt = String(m.text || '').replace(/\s+/g, ' ').trim();
      if (!txt) return;
      const i = txt.toLowerCase().indexOf(q);
      if (i < 0) return;
      const seg = txt.slice(Math.max(0, i - 2), Math.min(txt.length, i + q.length + 10));
      push(seg);
    });
  });
  return out;
}

// 文件 → 文本（txt/csv/md/json 前端读；其余上传云存储交给云函数解析）
function readTextFile(path) {
  return new Promise(function (resolve, reject) {
    wx.getFileSystemManager().readFile({
      filePath: path, encoding: 'utf8',
      success: (r) => resolve(String(r.data || '').slice(0, 12000)),
      fail: reject
    });
  });
}

const __compCfg = ({
  data: {
    messages: [],        // {id, role:'user'|'assistant', text, files?, items?, kbSources?, modelSource?, modelLabel?}
    input: '',
    inputRows: 1,          // v1.6.101：输入框当前行数（1~4，驱动胶囊/卡片圆角；高度由 textarea auto-height 自己撑）
    kbHeight: 0,           // v1.6.103：软键盘高度（px）—— 输入栏贴紧键盘，不再让系统把整页顶上去
    attachSheet: false,    // v1.6.104：附件选择弹层（点「＋」弹出：本地图片 / 微信聊天文件）
    chatScrollTop: 0,      // v1.6.103：对话区滚动位置驱动（大值 = 滚到底；替代 scroll-into-view 避免弹跳）
    stickBottom: true,     // v1.6.107：是否「贴底」—— 贴底时内容变长（思考/流式/落地）自动跟随滚到底，回答始终贴在输入框上方
    thinking: false,
    // v1.6.73：顶部「AI配单」tab 的「思考中」徽标 —— 只要当前会话在思考（界面在思考 或 后台在思考）就显示
    aiThinking: false,
    // v1.6.39：实时思考步骤（模型返回前由 poll 实时更新）
    liveSteps: [],
    liveDraft: '',
    liveThink: '',       // v1.6.151：模型思考原文（实时流式）
    liveStepsOpen: false, // v1.6.151：固定流程步骤默认折叠
    livePhase: '',
    livePhaseText: '',   // v1.6.89：把云端 phase 原始值（kb/stock/think…）映射成中文，界面不再直接显示 kb
    liveReply: '',       // v1.6.91：流式回答草稿（模型边生成边显示的正文）
    liveConfirms: [],    // v1.6.152：待确认的写操作（[{name,label}]）→ 显示「确认继续」
    liveBatches: [],     // v1.6.153：思考流水分批（像 WorkBuddy：当前批展开、上一批自动折叠）
    liveHints: [],       // v1.8.40：发送后的即时反馈流水（[{t:'正在…'}]，云端真实步骤到了自动隐藏）
    genStopped: false,   // v1.6.91：用户点了「停止生成」
    errorTip: '',
    pendingFiles: [],    // [{name, kind, text}]
    modelLabel: '平台模型',
    // v1.6.37：模型选择弹层（点右上角模型标签弹出）
    modelSheet: false,
    // v1.8.15：技能库 —— 按当前用户身份可调用的技能（点技能标签选择本次调用）
    skills: [],            // [{id,name,desc,callable,builtin}]
    skillSheet: false,
    activeSkill: null,     // {id,name} | null
    skillsBuiltin: false,  // v1.8.134：干净基线下内置技能每次配单全部生效（无勾选概念）
    // v1.6.133：参数列点开看完整参数（点单元格弹出，不撑破表格）
    paramDetail: { show: false, model: '', category: '', brand: '', text: '' },
    useMode: 'admin',
    modelOptions: [],      // [{mode:'my'|'company'|'admin', label, modelText, usable, reason}]
    kbCount: 0,
    scrollInto: '',
    tabEnter: '',
    // v1.6.49：顶部两个入口 ——「AI配单」= 新对话，「历史配单」= 历史会话列表
    histView: false,
    histConvs: [],        // [{id, title, timeText, count, hasItems}]
    histCount: 0,
    curConvId: '',
    // v1.6.61：会话切换 / 历史搜索
    //   · 思考中切到历史看另一条会话 = 两个聊天互不干扰（后台会话继续思考，回来能接着看到结果）
    //   · 历史配单支持关键词搜索（联想 + 模糊，匹配标题与消息正文）
    histKw: '',
    histSuggest: [],      // 联想候选（标题片段 / 关键词）
    histShown: [],        // 当前展示的历史列表（无关键词 = 全部；有关键词 = 命中）
    histScrollTop: 0,     // 搜索输入时把历史列表滚回顶部
    modelShort: '选择模型'
  },

  onLoad() {
    this._modelLabel(ai.getUseMode());
    // v1.6.49：恢复「当前会话」（多会话）；没有会话则空着等待新对话
    const c = loadConvs();
    currentConvId = c.cur || '';
    const hit = c.list.find(function (x) { return x.id === currentConvId; });
    const msgs = attachRich(hit ? (hit.msgs || []) : []);
    let maxId = 0; msgs.forEach(function (m) { if (m && Number(m.id) > maxId) maxId = Number(m.id); });
    if (maxId >= _msgId) _msgId = maxId + 1;
    // v1.6.73：页面重载后（退出再进），若当前会话仍有后台未回完的提问，恢复「思考中」徽标
    const still = !!(this._bgThinking && currentConvId && this._bgThinking[currentConvId]);
    this.setData({ messages: msgs, curConvId: currentConvId, aiThinking: still, thinking: still });
    this._refreshHist(c.list);
  },

  // v1.6.49：历史配单列表（新→旧）
  // v1.6.61：支持 histKw 搜索（标题 + 正文，模糊/联想），同时算 histSuggest / histShown
  _refreshHist(list, kw) {
    const q = (kw !== undefined ? kw : (this.data.histKw || '')).trim();
    const bgNow = this._bgThinking || {};
    const arr = (list || []).map(function (c) {
      const msgs = c.msgs || [];
      return {
        id: c.id, title: c.title || titleOf(msgs), timeText: timeText(c.time), count: msgs.length,
        hasItems: msgs.some(function (m) { return m.role === 'assistant' && m.items && m.items.length; }),
        // 正在思考：本进程后台登记中（切走仍在跑）的会话才标；历史遗留的未完成会话不冒充思考中
        pending: !!bgNow[c.id]
      };
    }).reverse();
    const shown = q ? arr.filter(function (x) { return convHit(x, q); }) : arr;
    this.setData({
      histConvs: arr, histCount: arr.length,
      histShown: shown,
      histSuggest: q ? convSuggest(list, q) : []
    });
  },

  // v1.8.39：删除单条历史配单（长按列表项 → 确认 → 本地删除 + 云端删同步）
  //   正在看的那条如果被删，回到空白新对话；正在思考的不允许删（避免结果写回已删会话）
  onHistLongPress(e) {
    const id = e.currentTarget.dataset.id || '';
    if (!id) return;
    if (this._bgThinking && this._bgThinking[id]) {
      wx.showToast({ title: '这条正在思考中，稍后再删', icon: 'none' });
      return;
    }
    const that = this;
    wx.showModal({
      title: '删除这条历史配单？',
      content: '删除后本机和云端都会移除，其它设备同步后也会消失；不影响其它历史。',
      confirmText: '删除', confirmColor: '#EF4444', cancelText: '取消',
      success(res) {
        if (!res || !res.confirm) return;
        that._removeConv(id);
      }
    });
  },
  _removeConv(id) {
    try {
      const c = loadConvs();
      const keep = (c.list || []).filter(function (x) { return x.id !== id; });
      let cur = c.cur || '';
      if (cur === id) cur = keep.length ? keep[keep.length - 1].id : '';
      saveConvs(keep, cur);
      try { deleteCloudConv([id]); } catch (eDC) {}
      if (currentConvId === id) {
        currentConvId = cur || '';
        const hit = keep.find(function (x) { return x.id === currentConvId; });
        const msgs = hit ? attachRich(hit.msgs || []) : [];
        this.setData({ messages: msgs, curConvId: currentConvId, histView: false, histKw: '', histShown: [], histSuggest: [], thinking: false, aiThinking: false, liveSteps: [], liveDraft: '', liveThink: '', livePhase: '', livePhaseText: '', errorTip: '' });
      }
      this._refreshHist(keep, this.data.histKw || '');
      wx.showToast({ title: '已删除', icon: 'none' });
    } catch (e) { wx.showToast({ title: '删除失败', icon: 'none' }); }
  },

  // v1.6.61：历史配单关键词输入（实时联想 + 模糊过滤）
  onHistKwInput(e) {
    const kw = (e && e.detail && e.detail.value) || '';
    this.setData({ histKw: kw });
    const c = loadConvs();
    this._refreshHist(c.list, kw);
    // 输入框（面板底部）→ 列表在 scroll-view 里：把列表滚回顶部，联想词与首条命中才能看到
    this._scrollHistTop();
  },
  _scrollHistTop() {
    if (this._histTopT) clearTimeout(this._histTopT);
    this._histTopT = setTimeout(() => { this.setData({ histScrollTop: 0 }); }, 30);
  },
  // 点联想词：填入搜索框并过滤
  pickHistSuggest(e) {
    const kw = (e.currentTarget.dataset.kw || '');
    this.setData({ histKw: kw });
    const c = loadConvs();
    this._refreshHist(c.list, kw);
  },
  // 清空历史搜索
  clearHistKw() {
    this.setData({ histKw: '', histSuggest: [] });
    const c = loadConvs();
    this._refreshHist(c.list, '');
  },

  // v1.6.49：顶部「AI配单」= 新对话（当前就是空的新对话时什么都不做；否则开一条空白新会话，当前会话留在历史里）
  // v1.6.61：新对话不关联历史会话（之前对话留在「历史配单」里，新会话从此空白开始）；
  //          思考中也允许点开「历史配单」看别的会话（相当于两个聊天页面互不打断）。
  // v1.6.73：★ 从「历史配单」点「AI配单」= 回到刚才那条对话（不是清空开新对话！）——
  //          之前一律走 newChat() 把 currentConvId 清空、messages 置空 → 用户思考中点历史再回来，
  //          刚才的提问就没了、历史里也找不回；现在 histView 时先回原会话。
  newChat() {
    if (this.data.histView) return this.backToChat();
    // 当前已是「空白新对话」且不在历史视图 → 无需再开
    if (!(this.data.messages || []).length && !this.data.thinking) return;
    // 若当前会话正在思考，先把它锁在后台（轮询继续跑，结果写回它自己的会话记录）
    this._detachThinking();
    // 新对话不绑定历史会话：从空白开始，之前的会话留在「历史配单」里
    currentConvId = '';
    this._blankNewConv = true;   // v1.8.102：标记空白新对话（防 onShow/_syncCloudHistory 回填历史会话）
    this.setData({
      messages: [], histView: false, input: '', pendingFiles: [], errorTip: '',
      liveSteps: [], liveDraft: '', livePhase: '', livePhaseText: '', curConvId: '', thinking: false,
      // v1.6.73：新对话是空白会话，没有在思考（其它会话的后台思考仍保留在 _bgThinking 里，列表项会显示）
      aiThinking: false,
      histKw: '', histShown: [], histSuggest: [], scrollInto: ''
    });
  },

  // v1.6.73：从历史视图回到当前对话（保留 currentConvId 与它的消息 / 思考态）
  backToChat() {
    const cid = currentConvId;
    const c = loadConvs();
    let hit = cid ? c.list.find(function (x) { return x.id === cid; }) : null;
    // v1.6.73 兜底：currentConvId 为空或已被裁剪时，回到最近一条会话（而不是空白页）
    if (!hit && c.list.length) hit = c.list[c.list.length - 1];
    const hitId = hit ? hit.id : cid;
    const msgs = hit ? attachRich(hit.msgs || []) : [];
    // 恢复消息 id 计数器（避免从历史恢复后新消息 id 与旧消息撞号）
    let maxId = 0; msgs.forEach(function (m) { if (m && Number(m.id) > maxId) maxId = Number(m.id); });
    if (maxId >= _msgId) _msgId = maxId + 1;
    const bgNow = this._bgThinking && hitId ? this._bgThinking[hitId] : null;
    const stillThinking = !!bgNow;
    this.setData({
      histView: false, histKw: '', histShown: [], histSuggest: [],
      messages: msgs, curConvId: hitId || '',
      thinking: stillThinking, aiThinking: stillThinking,
      liveSteps: bgNow ? (bgNow.steps || []) : [], liveDraft: bgNow ? (bgNow.draft || '') : '', liveThink: bgNow ? (bgNow.think || '') : '', livePhase: bgNow ? (bgNow.phase || '') : '', livePhaseText: phaseTextOf(bgNow ? bgNow.phase : '')
    });
    if (stillThinking && this._monitorBg) this._monitorBg();
    this._scrollBottom();
  },

  // v1.8.40：★ 即时反馈流水 —— 发送后立刻逐条显示「正在做的事」，不等云端步骤。
  //   每条间隔 intervalMs 推进；云端真实思考批（liveBatches）/ 正文（liveReply）/ 草稿 一到，
  //   wxml 条件自动把流水隐藏（见 tab-ai.wxml：只在 !liveBatches.length && !liveReply && !liveDraft 时显示），
  //   这里只是按节奏把 hints 逐条放出来；会话结束/切走时调 _stopLiveHints 清掉。
  _startLiveHints(cid, hints, intervalMs) {
    this._stopLiveHints();
    const list = (hints || []).slice();
    if (!list.length) return;
    const ms = Math.max(300, Number(intervalMs) || 1200);
    this._liveHints = list;
    this._liveHintIdx = 0;
    this._liveHintConv = cid || '';
    this._liveHintStart = Date.now();
    // 先把第一条亮出来（同步 setData，发消息后立刻有反馈）
    if (this._liveHintConv === currentConvId) this.setData({ liveHints: [{ t: list[0].t }] });
    this._liveHintTimer = setInterval(() => {
      try { this._syncLiveHints(); } catch (e) {}
    }, Math.min(ms, 800));
  },
  _stopLiveHints() {
    try { if (this._liveHintTimer) { clearInterval(this._liveHintTimer); this._liveHintTimer = null; } } catch (e) {}
    this._liveHints = null;
    this._liveHintIdx = 0;
    this._liveHintConv = '';
    this._liveHintStart = 0;
  },
  // v1.8.40：即时流水与云端真实进度同步 —— 每条 hint 带 at(毫秒) 时间点，时间到就显示；
  //   云端一旦有真实思考批/正文/草稿（或对应步骤已到），流水就整体隐藏（让位给真实思考内容）。
  _syncLiveHints(bg, nextReply) {
    const list = this._liveHints;
    if (!list || !list.length) return;
    const conv = this._liveHintConv;
    if (conv && conv !== currentConvId) return;
    const b = bg || (this._bgThinking && this._bgThinking[conv]) || null;
    // v1.8.41：只有「真实思考内容」到达才让位（思考批/正文/草稿）；steps 只是流程标签，
    //   准备阶段（检索知识库）steps 会先于思考出现 —— 不能让 steps 把流水撤掉，否则又只剩一句「正在分析」
    const hasReal = !!(b && ((b.batches && b.batches.length) || b.reply || b.draft) || nextReply);
    if (hasReal) {
      // 真实内容已到 → 流水隐藏并停表（wxml 也按 liveBatches 条件隐藏，这里保证状态同步）
      try { this._stopLiveHints(); this.setData({ liveHints: [] }); } catch (e) {}
      return;
    }
    const el = Date.now() - (this._liveHintStart || Date.now());
    const steps = (b && b.steps) || [];
    const phases = {};
    steps.forEach(function (s) { if (s && s.phase) phases[s.phase] = 1; });
    // 每条 hint：time（何时出现，毫秒）+ phase（云端对应步骤：出现该步骤即视为已做到）
    //   v1.8.41：检索（kb）那条按真实进度写「正在检索知识库 · 平台知识库（已读 1200 条）」，
    //   让用户看到「在动」而不是一句静止的「正在分析你的需求」。
    const kbHintT = function (t) {
      if (!(t && t.indexOf('知识库') >= 0)) return t;
      if (!(b && b.kbRead > 0)) return t;
      const sc = b.kbScopeNow || '';
      return '正在检索知识库' + (sc ? (' · ' + sc) : '') + '（已读 ' + b.kbRead + ' 条）…';
    };
    const shown = [];
    for (let i = 0; i < list.length; i++) {
      const h = list[i];
      if (h.phase && phases[h.phase]) { shown.push({ t: kbHintT(h.t) }); continue; }
      if (el >= (h.at || 0)) { shown.push({ t: kbHintT(h.t) }); continue; }
      break;
    }
    if (!shown.length) return;
    const prev = this.data.liveHints || [];
    if (prev.length !== shown.length || prev[shown.length - 1].t !== shown[shown.length - 1].t) {
      try { this.setData({ liveHints: shown }); } catch (e) {}
    }
  },

  // v1.6.49：顶部「历史配单」= 历史会话列表（v1.6.61：思考中也可打开，后台任务不中断）
  openHistory() {
    if (this.data.histView) {
      // 再点一次收起，回到当前对话（若当前会话在思考，_bgThinking 里仍有它，界面会恢复实时步骤）
      const curBg = this._bgThinking && currentConvId && this._bgThinking[currentConvId];
      this.setData({ histView: false, histKw: '', histShown: [], histSuggest: [], aiThinking: !!curBg });
      if (curBg) this.setData({ liveSteps: curBg.steps || [], liveDraft: curBg.draft || '', liveThink: curBg.think || '', livePhase: curBg.phase || '', livePhaseText: phaseTextOf(curBg.phase), thinking: true });
      return;
    }
    // 打开历史前把当前「正在思考」的会话记下来：它的轮询仍在跑，切回来可续看实时步骤
    if (this.data.thinking) this._detachThinking();
    // 历史列表 = 存储里的会话 + 本进程正在后台思考的会话（含刚 detach 的；它可能尚未落盘）
    const c = loadConvs();
    this._refreshHist(c.list, '');
    // v1.6.130：历史列表不再钉在 scroll-into-view="ai-bottom"（否则列表被锁在滚动极限、
    //   拉起即回弹，且后台任务落地时 _scrollBottom 会反复把列表拽回底部）；
    //   改为从顶部开始，用户可自由上下滚动查看最后一张卡片。
    this.setData({ histView: true, histCount: c.list.length, histKw: '', scrollInto: '', histScrollTop: 0 });
    if (this._bgThinking && Object.keys(this._bgThinking).length) this._monitorBg();
  },

  // v1.6.61：思考中的会话切到后台 → 丢弃界面态，但保留它的轮询与结果写入
  _detachThinking() {
    const curId = currentConvId;
    if (this.data.thinking && curId) {
      // 把当前界面上的消息写回该会话，并记下它还在思考（后台轮询在跑，结果按 cid 写回）
      persistConv(curId, this.data.messages, { thinking: true, liveSteps: this.data.liveSteps || [], livePhase: this.data.livePhase || '' });
      // v1.6.73：界面 thinking 收起，但 aiThinking（顶部「AI配单」tab 的徽标）保持 true —— 后台还在思考
      this.setData({ thinking: false, aiThinking: true });
    }
  },

  // v1.6.49：点历史里的一条 → 打开该会话继续对话
  // v1.6.61：思考中也能打开别的会话（两个聊天页面互不影响）；正在思考的会话在历史里标「思考中」
  openHistoryConv(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const c = loadConvs();
    const hit = c.list.find(function (x) { return x.id === id; });
    if (!hit) return;
    // 离开当前会话（若在思考，让它留在后台继续）
    if (currentConvId && currentConvId !== id) this._detachThinking();
    currentConvId = id;
    saveConvs(c.list, id);
    const msgs = attachRich(hit.msgs || []);
    let maxId = 0; msgs.forEach(function (m) { if (m && Number(m.id) > maxId) maxId = Number(m.id); });
    if (maxId >= _msgId) _msgId = maxId + 1;
    // 该会话是否还有后台未回完的提问（轮询在跑）→ 恢复「思考中」界面
    // v1.6.61：是否还在思考 —— 以当前进程的后台登记为准（切走时登记 / 轮询中登记），
    // 不信任旧记录里残留的 thinking 标记（上次退出时未完成的会话不该永远显示「思考中」）。
    const stillThinking = !!(this._bgThinking && this._bgThinking[id]);
    const live = (this._bgThinking && this._bgThinking[id]) || {};
    this.setData({
      messages: msgs, histView: false, curConvId: id, errorTip: '',
      liveSteps: live.steps || [], liveDraft: live.draft || '', liveThink: live.think || '', livePhase: live.phase || '', livePhaseText: phaseLabelOf(live),
      thinking: stillThinking,
      // v1.6.73：顶部「AI配单」tab 的「思考中」徽标 = 正在看的这条会话是否在思考
      aiThinking: stillThinking
    });
    // 从历史回来：若有后台思考，把它的实时步骤/草稿补上
    if (stillThinking && this._bgThinking && this._bgThinking[id]) {
      const bg = this._bgThinking[id];
      this.setData({ liveSteps: bg.steps || [], liveDraft: bg.draft || '', liveThink: bg.think || '', livePhase: bg.phase || '', livePhaseText: phaseLabelOf(bg) });
      if (this._monitorBg) this._monitorBg();
    }
    this._scrollBottom();
  },

  // v1.6.61：后台思考监控 —— 切到历史时也要看到「另一条会话还在思考」并自动刷新它的状态。
  // 每 1.2s 扫一次 _bgThinking：有结果就重读存储刷新历史列表（「思考中」徽标 / 新回复出现），
  // 全部结束自动停表。
  _monitorBg() {
    if (!this._bgThinking || !Object.keys(this._bgThinking).length) {
      if (this._monT) { clearInterval(this._monT); this._monT = null; }
      return;
    }
    if (this._monT) return;
    this._monT = setInterval(() => {
      const ids = Object.keys(this._bgThinking || {});
      if (!ids.length) { clearInterval(this._monT); this._monT = null; return; }
      this._refreshHist(loadConvs().list);
    }, 1200);
  },

  // v1.8.17：云端历史同步 —— 拉云端合并到本地；若当前界面是空的新对话且本地无当前会话，可回填最近一条
  _syncCloudHistory() {
    if (this._cloudSyncBusy) return;
    this._cloudSyncBusy = true;
    Promise.resolve(pullConvsFromCloud()).then((res) => {
      this._cloudSyncBusy = false;
      if (!res || !res.list || !res.list.length) return;
      try { this._refreshHist(res.list, this.data.histKw || ''); } catch (e) {}
      // 当前没有打开任何会话（新设备首次进来）→ 自动恢复最近一条会话，直接看到历史
      // v1.8.102：★ 若用户正在「空白新对话」或已选好待发文件（pendingFiles）→ 不自动回填历史会话，
      //   否则「新对话 → 选文件 → 回来」会被历史会话顶掉（用户实证）
      const _blankNew = !this.data.histView && !currentConvId && !(this.data.messages && this.data.messages.length);
      const _guardNew = (this.data.pendingFiles && this.data.pendingFiles.length) || this._blankNewConv;
      if (_blankNew && !_guardNew) {
        const last = res.list[res.list.length - 1];
        if (last && last.id) {
          currentConvId = last.id;
          const msgs = attachRich(last.msgs || []);
          this.setData({ messages: msgs, curConvId: currentConvId, stickBottom: true });
          try { this._scrollBottom(true); } catch (e2) {}
        }
      }
    }).catch(function () { this._cloudSyncBusy = false; }.bind(this));
  },

  // 由宿主页切栏时调用（同原页面 onShow）
  onShow() {
    // 液态玻璃底部 Tab Bar（custom-tab-bar）：同步当前选中项（1=AI配单）+ 水滴滑动
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().selectTab(1);
    }
    // v1.8.82：★ 重进小程序时，以「本地存储里的当前会话」为准恢复对话（之前只信内存 data，
    //   若 data 落后于存储（页面重载/切栏重建/后台写回后没刷新）就会出现「答案消失」）；
    //   只有存储里有当前会话且有消息、而界面消息为空或比存储旧时才覆盖，避免打断正在看的滚动/思考态。
    try {
      const _c0 = loadConvs();
      if (!this.data.histView) {
        // v1.8.103：★ 界面已是空白新对话（_blankNewConv 或待发文件已选）→ 不要用 storage 的 cur 把历史会话塞回来
        const _keepBlank = this._blankNewConv || (this.data.pendingFiles && this.data.pendingFiles.length);
        const _cid = _keepBlank ? '' : (currentConvId || _c0.cur || '');
        const _hit = _cid ? _c0.list.find(function (x) { return x.id === _cid; }) : null;
        const _stored = _hit && Array.isArray(_hit.msgs) ? _hit.msgs : [];
        const _curMsgs = this.data.messages || [];
        if (_stored.length && (!_curMsgs.length || _stored.length > _curMsgs.length)) {
          currentConvId = _cid;
          const _msgs = attachRich(_stored);
          let _mx = 0; _msgs.forEach(function (m) { if (m && Number(m.id) > _mx) _mx = Number(m.id); });
          if (_mx >= _msgId) _msgId = _mx + 1;
          const _bg = this._bgThinking && _cid && this._bgThinking[_cid];
          this.setData({ messages: _msgs, curConvId: _cid, thinking: !!_bg, aiThinking: !!_bg, stickBottom: true });
        }
      }
    } catch (eRS0) {}
    // v1.6.74：结果页「重新生成」把新清单写回会话存储后回到这里 → 重新读一次当前会话，
    //          否则界面还显示旧清单/旧回答（历史配单里已经新了）。
    try {
      const stamp = wx.getStorageSync('ai.regenStamp') || 0;
      if (stamp && stamp !== this._lastRegenStamp) {
        this._lastRegenStamp = stamp;
        if (!this.data.histView) {
          const c = loadConvs();
          const hit = c.list.find(function (x) { return x.id === currentConvId; });
          if (hit) {
            const msgs = attachRich(hit.msgs || []);
            const bg = this._bgThinking && currentConvId && this._bgThinking[currentConvId];
            this.setData({ messages: msgs, thinking: !!bg, aiThinking: !!bg });
          }
        }
        this._refreshHist(loadConvs().list);
      }
    } catch (e) {}
    // 页面进场动画按当前开关决定是否播放（v1.5.87 起暂关，只保留链路）
    tabTransition.applyEnter(this);
    // v1.6.9：恢复出的聊天记录，进来时滚到底部（看到最新一条）
    // v1.6.107：切回 AI 栏时强制贴底（之前可能被上滑过）
    if (this.data.messages && this.data.messages.length) { this.setData({ stickBottom: true }); this._scrollBottom(true); }
    // v1.8.155：先等登录就绪（waitReady）再发 aiConfig 请求 ——
    //   以前本组件 onShow 早于 login 回包时就会打 getModels / skills / kbPendingStatus，
    //   身份未落地被云端拒绝或拿到空结果（7 天 133 次无效 aiConfig 调用）。
    waitReady().then(() => {
      // 每次回到本页刷新模型标签 + 知识库条数
      ai.getModels().then((res) => {
        if (res && res.success) {
          // v1.6.30：优先用服务端算好的 effectiveMode 对账（退出再进不再把平台模型显示成个人模型）
          // v1.6.37：同时把三段可用性算成弹层选项 + 右上角标签带模型名
          const mode = (res.effectiveMode !== undefined ? res.effectiveMode : ai.getUseMode()) || ai.getUseMode();
          if (res.effectiveMode && ai.getUseMode() !== res.effectiveMode) ai.setUseMode(res.effectiveMode);
          this._applyModels(res, mode);
        }
      }).catch(function () {});
      // v1.8.14：管理员审完后，提交人聊天卡回写「已采用写入 / 已丢弃」
      try { this._refreshKbPendingStatus(); } catch (eKbS) {}
      // v1.8.15：刷新按身份可见且可调用的技能库
      try { this.loadSkills(); } catch (eSk) {}
    }).catch(function () {});
    // v1.8.17：从云端拉一次历史配单并与本机合并（换设备也能看到历史；拉完刷新历史列表）
    // v1.8.103：★ 选文件/拍照回来（onShow 被系统再次触发）时不拉云端历史回填 —— 用户正在空白新对话里选文件，
    //   60 天内刚选过（< 3 秒）就跳过本次；正常切栏/首次进入仍同步
    try { if (!this._skipCloudHistOnce) { this._skipCloudHistOnce = false; this._syncCloudHistory(); } else { this._skipCloudHistOnce = false; } } catch (eCloudH) {}
    // v1.6.86：对话里不再展示知识库条数（用户要求）—— 不再请求 kbCount、欢迎语也不显示「共 N 条」
    // v1.6.61：从别的 tab 切回「AI配单」时，若有后台会话仍在思考，恢复它的监控
    if (this._bgThinking && Object.keys(this._bgThinking).length) {
      try { this._monitorBg(); } catch (e) {}
    }
    // v1.6.77：结果页「重新生成」把修改需求写进 ai.pendingRegen 后回到这里 —— 取出来发到对话框（走正常任务）
    this._consumePendingRegen();
  },

  // v1.6.77：取走结果页留下的重新生成需求，拼成一句话发到当前对话（等价于用户自己在输入框里打出来发送）
  _consumePendingRegen() {
    let raw = null;
    try { raw = wx.getStorageSync('ai.pendingRegen'); } catch (e) { raw = null; }
    if (!raw) return;
    // ⚠️ 先别删：当前对话还在思考时不能发（会丢需求）→ 只保留，等思考结束再取
    if (this.data.thinking) return;
    let p = null;
    try { p = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { p = null; }
    if (!p) return;
    // 回到那条会话（如果结果页来自别的会话，切过去）；没有会话 id 就在当前对话里发
    if (p.conversationId && p.conversationId !== currentConvId) {
      const c = loadConvs();
      const hit = c.list.find(function (x) { return x.id === p.conversationId; });
      if (hit) {
        try { this._detachThinking(); } catch (e) {}
        currentConvId = p.conversationId;
        saveConvs(c.list, currentConvId);
        const msgs = attachRich(hit.msgs || []);
        let maxId = 0; msgs.forEach(function (m) { if (m && Number(m.id) > maxId) maxId = Number(m.id); });
        if (maxId >= _msgId) _msgId = maxId + 1;
        this.setData({ messages: msgs, histView: false, histKw: '', histShown: [], histSuggest: [], curConvId: currentConvId, thinking: false, aiThinking: false, liveSteps: [], liveDraft: '', livePhase: '', livePhaseText: '', errorTip: '', stickBottom: true });
      }
    }
    if (this.data.histView) { this.setData({ histView: false }); }
    if (this.data.thinking) return; // 正在思考中就不重复发（需求先留着，思考结束后再取）
    // 现在真发：发之前把存储里的需求清掉（避免 onShow 多次触发重复发送）
    try { wx.removeStorageSync('ai.pendingRegen'); } catch (e) {}
    // 拼一句话：修改意见 +（上次清单摘要，方便用户在对话框里也能看到「在改什么」）
    const fb = String(p.feedback || '').trim();
    const items = (p.lastItems || []).filter(function (x) { return x && x.model; });
    const brief = items.length ? items.slice(0, 6).map(function (x) { return x.model + '×' + (x.qty || 1); }).join('、') + (items.length > 6 ? ' 等 ' + items.length + ' 款' : '') : '';
    let text = '';
    if (fb) text = '在上一版配单基础上修改：' + fb + (brief ? '（上次清单：' + brief + '）' : '');
    else text = '请基于上一版配单重新生成一版' + (brief ? '（上次清单：' + brief + '）' : '');
    // 把「上次清单/上次回答」作为 regen 上下文也带上，让模型知道保留什么、改什么
    const regenCtx = { lastItems: items, feedback: fb, lastReply: p.lastReply || '', origText: p.origText || '', taskId: String(p.taskId || '') };
    try {
      this._pendingRegenCtx = regenCtx;
      this.setData({ input: text, errorTip: '' });
      // 发到对话框：走正常 send（会显示用户消息、思考、结果，历史配单里也有这条）
      this.send();
      // v1.8.48：改写意见作为隐式反馈留痕（不进赞/踩统计，供成长中心回放与归因）
      if (fb && regenCtx.taskId) {
        try {
          const ai = require('../../services/ai');
          if (ai && typeof ai.feedback === 'function') {
            ai.feedback({ kind: 'regen', value: 'down', valueIgnored: true, msgId: String(p.convMsgId || ''), taskId: regenCtx.taskId, comment: fb, question: p.origText || '' }).catch(function () {});
          }
        } catch (eFb) {}
      }
    } catch (e) { this._pendingRegenCtx = null; }
  },

  // v1.6.61：组件离开（卸载 / 宿主页隐藏）时停掉历史列表的轮询监控（思考中的会话由各自的 waitTask 继续写回存储）
  // ⚠️ makeTabComponent 不转发 detached，只转发 onUnload / onHide，这里统一走 onUnload
  onUnload() {
    if (this._monT) { clearInterval(this._monT); this._monT = null; }
    try { this._stopLiveHints(); } catch (eLH0) {}
    if (this._histTopT) { clearTimeout(this._histTopT); this._histTopT = null; }
    if (this._scrollThrottle) { clearTimeout(this._scrollThrottle); this._scrollThrottle = null; }
    // v1.6.105：滚底合并定时器一并清理
    if (this._lineTimer) { clearTimeout(this._lineTimer); this._lineTimer = null; }
    if (this._afterTimer) { clearTimeout(this._afterTimer); this._afterTimer = null; }
    if (this._onScrollT) { clearTimeout(this._onScrollT); this._onScrollT = null; }
    if (this._growT) { clearTimeout(this._growT); this._growT = null; }
    if (this._growPoll) { clearTimeout(this._growPoll); this._growPoll = null; }
    // v1.6.129：落地多拍兜底滚底的定时器一并清理（防卸载后还 setData）
    if (Array.isArray(this._landTimers)) { this._landTimers.forEach(function (t) { clearTimeout(t); }); this._landTimers = []; }
    this._landAt = 0;
    this._sbRaf = false;
  },

  _modelLabel(mode) {
    const map = { my: '我的模型', company: '公司模型', admin: '平台模型' };
    this.setData({ modelLabel: map[mode] || '平台模型', modelShort: '选择模型' });
  },

  _labelOf(res, mode) {
    // v1.6.37：标签带模型名：「平台模型 · deepseek-flash」；没有模型名时只显示来源
    const nm = function (x) { return (x && x.model) ? (' · ' + x.model) : ''; };
    if (mode === 'my' && res.my) return '我的模型' + nm(res.my);
    if (mode === 'company' && res.company) return '公司模型' + nm(res.company);
    if (res.platform && res.platform.available) return '平台模型' + nm(res.platform);
    if (res.my) return '我的模型' + nm(res.my);
    if (res.company) return '公司模型' + nm(res.company);
    return '未配置模型';
  },

  // v1.6.37：把 getModels 结果算成弹层三段（个人/公司/公用）的可用性与模型名
  _applyModels(res, mode) {
    const hasMy = !!(res.my && res.my.hasKey && res.my.model);
    const hasCo = !!(res.company && res.company.hasKey && res.company.model);
    const hasAd = !!(res.platform && res.platform.available);
    const myText = hasMy ? ('模型：' + (res.my.model || '—')) : '尚未配置（到「通用设置 → AI 设置」填写）';
    const coText = res.company
      ? (hasCo ? ('模型：' + (res.company.model || '—')) : '公司管理员尚未配置公司模型')
      : '你还没有加入公司';
    const adText = hasAd ? ('模型：' + (res.platform.model || '—')) : '平台模型未开放使用';
    const opts = [
      { mode: 'my', label: '个人模型', modelText: myText, usable: hasMy, reason: hasMy ? '' : '未配置' },
      { mode: 'company', label: '公司模型', modelText: coText, usable: hasCo, reason: hasCo ? '' : '不可用' },
      { mode: 'admin', label: '平台模型', modelText: adText, usable: hasAd, reason: hasAd ? '' : '未开放' }
    ];
    // v1.6.49：右上角入口缩小 —— 只显示「个人/公司/公用 · 模型名」，完整来源在弹层里
    const shortMap = { my: '个人', company: '公司', admin: '公用' };
    const curOpt = opts.find(function (x) { return x.mode === mode; }) || opts[2];
    const mn = (curOpt.modelText || '').indexOf('模型：') === 0 ? curOpt.modelText.slice(3) : '';
    const short = shortMap[mode] || '公用';
    // v1.6.50：模型入口只显示模型名（没有则显示「选择模型」）；个人/公司/公用来源在弹层里看清
    this.setData({ modelOptions: opts, useMode: mode, modelLabel: this._labelOf(res, mode), modelShort: mn || '选择模型' });
  },

  // v1.6.37：点右上角模型标签 → 弹出「个人 / 公司 / 公用」选择（不跳设置页；配置入口在弹层提示里）
  // v1.8.15：技能库 —— 按当前用户身份取可调用技能
  loadSkills() {
    let ai = null;
    try { ai = require('../../services/ai'); } catch (e) {}
    if (!ai || typeof ai.skillsList !== 'function') return;
    Promise.resolve(ai.skillsList()).then(function (r) {
      if (!r || !r.success) return;
      const allItems = r.items || [];
      const list = allItems.filter(function (s) { return s && s.enabled !== false && s.callable !== false; }).map(function (s) {
        return { id: s.id, name: s.name, desc: s.desc || '', isDefault: !!s.isDefault, builtin: !!s.builtin };
      });
      // v1.8.134：干净基线 / 内置技能 —— 这 3 个技能每次配单全部生效，没有「选一个」这回事
      //   → 胶囊显示「技能 · N项已启用」，弹层每个都标「✓ 已启用」，不再出现「没勾选却全参与」的错觉
      const builtinOn = !!r.cleanBase || (list.length > 0 && list.every(function (x) { return x.builtin; }));
      if (builtinOn && list.length) {
        const blist = list.map(function (x) { return Object.assign({}, x, { builtin: true, isDefault: false }); });
        this.setData({ skills: blist, skillsBuiltin: true, defaultSkill: null, activeSkill: { id: '__builtin__', name: '技能 · ' + blist.length + '项已启用', builtin: true } });
        return;
      }
      // v1.8.43：默认技能 —— 超管设了「默认」后，用户没手动选技能时自动用它（默认调用）
      const def = list.find(function (x) { return x.isDefault; }) || null;
      const cur = this.data.activeSkill;
      const still = cur ? list.find(function (x) { return x.id === cur.id; }) : null;
      // 用户手动点过「不使用任何技能」(activeSkillExplicitlyCleared) → 不自动套默认
      const useDefault = !cur && !this._skillCleared && def ? { id: def.id, name: def.name, isDefault: true } : (still ? { id: still.id, name: still.name, isDefault: !!still.isDefault } : null);
      this.setData({ skills: list, skillsBuiltin: false, defaultSkill: def ? { id: def.id, name: def.name } : null, activeSkill: useDefault });
    }.bind(this)).catch(function () {});
  },
  openSkillSheet() { this.setData({ skillSheet: true }); },
  closeSkillSheet() { this.setData({ skillSheet: false }); },
  pickSkill(e) {
    // v1.8.134：内置技能全部常驻，点条目只关闭弹层（不假装能单独勾选/取消）
    if (this.data.skillsBuiltin) return this.setData({ skillSheet: false });
    const id = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '');
    if (!id) return this.setData({ skillSheet: false, activeSkill: null });
    const it = (this.data.skills || []).find(function (x) { return x.id === id; });
    if (!it) return;
    this._skillCleared = false;
    this.setData({ activeSkill: { id: it.id, name: it.name, isDefault: !!it.isDefault }, skillSheet: false });
  },
  clearSkill() {
    if (this.data.skillsBuiltin) return this.setData({ skillSheet: false });
    this._skillCleared = true; this.setData({ activeSkill: null, skillSheet: false });
  },
  openModelSheet() {
    const that = this;
    this.setData({ modelSheet: true });
    ai.getModels().then(function (res) {
      if (res && res.success) {
        const mode = (res.effectiveMode !== undefined ? res.effectiveMode : ai.getUseMode()) || ai.getUseMode();
        that._applyModels(res, mode);
      }
    }).catch(function () {});
  },
  closeModelSheet() { this.setData({ modelSheet: false }); },
  noop() {},
  // 选中某个模型：写本机偏好 → 下次配单就用它；标签立刻更新
  pickModel(e) {
    const m = e.currentTarget.dataset.m;
    const opt = (this.data.modelOptions || []).find(function (x) { return x.mode === m; });
    if (!opt) return;
    if (!opt.usable) {
      wx.showToast({ title: opt.mode === 'company' ? '公司模型不可用：' + opt.modelText : (opt.mode === 'admin' ? '平台模型未开放' : '个人模型尚未配置'), icon: 'none', duration: 2200 });
      return;
    }
    ai.setUseMode(m);
    const label = opt.label + (opt.modelText && opt.modelText.indexOf('模型：') === 0 ? ' · ' + opt.modelText.slice(3) : '');
    const shortName = label.indexOf(' · ') > 0 ? label.slice(label.indexOf(' · ') + 3) : '选择模型';
    this.setData({ modelSheet: false, useMode: m, modelLabel: label, modelShort: shortName });
    wx.showToast({ title: '已切换为' + opt.label, icon: 'none' });
  },
  // 保留旧入口名（若还有地方调用）：改为打开选择弹层
  goModels() { this.openModelSheet(); },

  onInput(e) {
    const v = e.detail.value;
    const patch = { input: v };
    // v1.6.101：按字符数估行数（textarea 宽度约 15 个中文字/行），用于切换单行胶囊 / 多行卡片圆角 + 最多 4 行
    patch.inputRows = Math.min(4, this._rowsOf(v));
    this.setData(patch);
  },
  // 估算输入框行数（换行符 + 按行宽折行），上限 4
  _rowsOf(v) {
    const n = String(v || '').split('\n').reduce(function (acc, seg) { return acc + Math.max(1, Math.ceil(seg.length / 15)); }, 0);
    return Math.max(1, Math.min(4, n || 1));
  },
  // v1.6.103：键盘弹起/收起/高度变化 —— 只改输入栏底部让位，不动整页（不触发系统推屏→不弹跳）
  onKeyboardHeight(e) {
    const h = Math.max(0, Math.round(Number(e && e.detail && e.detail.height) || 0));
    if (h === (this.data.kbHeight || 0)) return;
    this.setData({ kbHeight: h });
    this._scrollBottomAfter(80);
  },

  // v1.6.101：textarea 行数变化（回车换行 / 字数超出行宽自动折行）→ 输入框已随内容变高，
  //   这里同步把对话滚动到底，让最下面一条消息跟着上拉，不被变高的输入栏压住
  onInputLine(e) {
    const cur = (e && e.detail && Number(e.detail.lineCount)) || 1;
    const rows = Math.max(1, Math.min(4, cur));
    const prevRows = this.data.inputRows || 1;
    if (rows !== prevRows) this.setData({ inputRows: rows });
    // v1.6.105：换行/折行可能一帧内连发多次（高度逐帧变化），全部合并成一次滚底 → 不再弹跳。
    //   等 auto-height 撑开（约 50ms）后再调 throttle（约 120ms）→ 一帧内多次 linechange 只滚一次
    if (this._lineTimer) clearTimeout(this._lineTimer);
    this._lineTimer = setTimeout(() => { try { this._scrollBottomThrottled(); } catch (err) {} }, 50);
  },

  askQuick(e) {
    const q = e.currentTarget.dataset.q || '';
    this.setData({ input: q });
    this.send();
  },

  // v1.6.104：点「＋」弹出附件选择（本地图片 / 微信聊天文件）
  openAttachSheet() {
    if (this.data.thinking) { wx.showToast({ title: '正在思考中，稍后再选', icon: 'none' }); return; }
    this.setData({ attachSheet: true });
  },
  closeAttachSheet() { this.setData({ attachSheet: false }); },
  pickAttachImage() {
    this.setData({ attachSheet: false });
    setTimeout(() => { this.chooseImage(); }, 60);
  },
  pickAttachFile() {
    this.setData({ attachSheet: false });
    setTimeout(() => { this.chooseFile(); }, 60);
  },

  // 选文件：从聊天记录里选（图片/PDF/表格/文档/文本）
  chooseFile() {
    const that = this;
    this._skipCloudHistOnce = true;   // v1.8.103：选文件返回触发的 onShow 不拉云端历史（避免把新对话切回历史会话）
    wx.chooseMessageFile({
      count: 9,
      type: 'all',
      success: async function (res) {
        const files = res.tempFiles || [];
        const next = [];
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const name = f.name || '文件';
          const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
          const kind = /^(jpg|jpeg|png|webp|gif|bmp)$/i.test(ext) ? 'image'
            : /^(xlsx?)$/i.test(ext) ? 'xlsx'
            : /^(pdf)$/i.test(ext) ? 'pdf'
            : /^(docx?)$/i.test(ext) ? 'docx'
            : /^(dwg|dxf)$/i.test(ext) ? 'cad'
            : 'text';
          // v1.8.150：CAD 图纸直接解析上限 20MB，选文件时就提示，避免白等上传
          if (kind === 'cad' && f.size && f.size > 20 * 1024 * 1024) {
            wx.showToast({ title: '图纸超过20MB，建议拆分或给材料表', icon: 'none', duration: 2500 });
          }
          if (ai.isPlainTextFile(name)) {
            try {
              const text = await readTextFile(f.path);
              next.push({ name: name, kind: 'text', text: text.slice(0, 8000) });
            } catch (e2) { wx.showToast({ title: name + ' 读取失败', icon: 'none' }); }
          } else {
            // 非文本：上传云存储，拿到 fileID 后交给云函数解析（这里简化：带 fileID 走云端解析）
            try {
              const up = await wx.cloud.uploadFile({
                cloudPath: 'ai/upload/' + Date.now() + '-' + i + '.' + (ext || 'bin'),
                filePath: f.path
              });
              // v1.8.111：同时记住本地上传原件路径 —— 结果页「原表增补」读原表时用本地文件最稳（云端 fileID 会过期/失效），避免「没在原表基础上出」
              next.push({ name: name, kind: kind, fileID: up.fileID, path: f.path });
            } catch (e3) { wx.showToast({ title: name + ' 上传失败', icon: 'none' }); }
          }
        }
        if (next.length) {
          // v1.6.38：多次选择合并（同名同大小不重复加），最多 9 个
          const merged = (that.data.pendingFiles || []).slice();
          next.forEach(function (n) {
            const dup = merged.some(function (m) { return m && m.name === n.name && (m.fileID || '') === (n.fileID || ''); });
            if (!dup) merged.push(n);
          });
          that.setData({ pendingFiles: merged.slice(0, 9), histView: false });
          // v1.8.129：附件条占位出现后对话区变矮 → 贴底的话重新滚到底，最后一条回答不被挤掉
          try { that._scrollBottom(); } catch (eSB1) {}
        } else {
          // 用户取消了选择 —— 若此刻界面被切到历史，也拉回对话页
          if (that.data.histView) that.setData({ histView: false });
        }
      },
      fail: function () { if (that.data.histView) that.setData({ histView: false }); }
    });
  },

  // v1.6.90：选择图片（相册 / 拍照）—— 之前只有「＋」走 chooseMessageFile（只能选微信聊天里的文件），
  //   手机相册里拍的图 / 截图选不到。这里单独走 wx.chooseMedia（相册+相机），压缩后上传云存储，
  //   以「图片附件」进待发送列表（带缩略图）；发送时同其它附件一起交给云端（kind=image）。
  chooseImage() {
    this._skipCloudHistOnce = true;   // v1.8.103：选图/拍照返回触发的 onShow 不拉云端历史
    // 正在思考时不允许再加图（与 send 的 thinking 闸门一致，避免选了图却发不出去）
    if (this.data.thinking) { wx.showToast({ title: '正在思考中，稍后再选', icon: 'none' }); return; }
    const that = this;
    const picked = function (res) {
      const files = (res && res.tempFiles) || [];
      const next = [];
      files.forEach(function (f, i) {
        const p = f && f.tempFilePath;
        if (!p) return;
        next.push({ path: p, i: i });
      });
      if (!next.length) return;
      that._addImages(next);
    };
    if (typeof wx.chooseMedia === 'function') {
      wx.chooseMedia({
        count: 4,
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        sizeType: ['compressed'],
        success: picked,
        fail: function () { /* 用户取消不算错误 */ }
      });
    } else if (typeof wx.chooseImage === 'function') {
      wx.chooseImage({
        count: 4,
        sizeType: ['compressed'],
        sourceType: ['album', 'camera'],
        success: function (res) {
          picked({ tempFiles: (res.tempFiles || []).map(function (f, i) { return { tempFilePath: (f && f.path) || (res.tempFilePaths && res.tempFilePaths[i]) || '' }; }) });
        },
        fail: function () {}
      });
    } else {
      wx.showToast({ title: '当前微信版本不支持选图', icon: 'none' });
    }
  },

  // 图片 → 压缩 → 上传云存储 → 写入待发送附件（带本地缩略图）
  async _addImages(list) {
    const that = this;
    const merged = (this.data.pendingFiles || []).slice();
    let fail = 0;
    for (let k = 0; k < list.length; k++) {
      const item = list[k];
      let src = item.path;
      // v1.6.162：★ 图片别压太狠 —— 表格里的小字需要看清，之前压到 1280px/质量75 细节糊掉；
      //   改为长边 2048px、质量 85（仍控制在几 MB 内，视觉模型足以读表格）。
      try {
        if (typeof wx.compressImage === 'function') {
          src = await new Promise(function (resolve) {
            wx.compressImage({ src: item.path, quality: 85, compressedWidth: 2048, success: function (r) { resolve((r && r.tempFilePath) || item.path); }, fail: function () { resolve(item.path); } });
          });
        }
      } catch (e) { src = item.path; }
      const name = '图片_' + Date.now() + '_' + (k + 1) + '.jpg';
      try {
        const up = await wx.cloud.uploadFile({ cloudPath: 'ai/upload/' + Date.now() + '-' + k + '-' + Math.floor(Math.random() * 10000) + '.jpg', filePath: src });
        if (!up || !up.fileID) { fail++; continue; }
        merged.push({ name: name, kind: 'image', fileID: up.fileID, thumb: item.path });
      } catch (e2) { fail++; }
    }
    if (merged.length > 9) merged.length = 9;
    this.setData({ pendingFiles: merged });
    try { this._scrollBottom(); } catch (eSB) {}
    if (fail) wx.showToast({ title: fail + ' 张图片上传失败', icon: 'none' });
  },

  removeFile(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const arr = this.data.pendingFiles.slice();
    arr.splice(i, 1);
    this.setData({ pendingFiles: arr });
    try { this._scrollBottom(); } catch (eSB2) {}
  },

  // v1.6.38：一键清空待发送文件
  clearFiles() {
    this.setData({ pendingFiles: [] });
    try { this._scrollBottom(); } catch (eSB3) {}
  },

  // 发送：文本 + 附件 → 提交异步任务 → 轮询
  // v1.6.61：会话与界面解耦 —— 思考中允许切到历史看别的会话（后台轮询继续），
  //          结果 / 报错都写回「发起这次提问的那个会话」，界面只在仍在看它时才刷新。
  async send() {
    if (this.data.thinking) return;
    const text = (this.data.input || '').trim();
    const files = this.data.pendingFiles || [];
    if (!text && !files.length) return;

    // 保存第一轮原始需求（重新生成弹层里展示「原始需求」）
    if (text && !wx.getStorageSync('ai.lastQuestion')) {
      try { wx.setStorageSync('ai.lastQuestion', text); } catch (e) {}
    }
    // v1.6.22：用户消息带出原附件信息（fileID 用于「工程造价表原地替换」时回读原 xlsx）
    // v1.6.90：用户消息附件带 thumb（图片缩略图，历史里回看用）
    // v1.8.111：消息里的附件同时记下本地原件路径 path —— 结果页「原表增补」直接读本地原件，不依赖会过期的云端 fileID
    const userMsg = { id: nextId(), role: 'user', text: text, files: files.map(function (f) { return { name: f.name, kind: f.kind || '', fileID: f.fileID || '', thumb: f.thumb || '', path: f.path || '' }; }), q: text };
    const messages = this.data.messages.concat([userMsg]);
    // v1.8.125：★ 追问轮次沿用本会话最近一次上传的「表格原件」（原表）——
    //   用户追问「原表不变，直接在原表后加列…」时不会重传 xlsx；之前 filePayload 只认本轮 pendingFiles →
    //   云端 payload.files 为空 → 解析不到原表行（无【原表工程量】注入、模型也看不到原表）→ 只能另出一张表
    //   （用户反馈：还是没在原表输出表格）。这里把上轮原表附件带进本轮 payload（不写进 userMsg.files，界面不重复显示附件）。
    let filesForRun = files.slice();
    let _carryOrig = null;
    if (!filesForRun.some(function (f) { return f && /\.(xlsx?|csv)$/i.test(f.name || ''); })) {
      for (let _mi = messages.length - 2; _mi >= 0; _mi--) {
        const _mm = messages[_mi];
        if (!_mm || _mm.role !== 'user' || !Array.isArray(_mm.files)) continue;
        const _of = _mm.files.find(function (f) { return f && /\.(xlsx?|csv)$/i.test(f.name || '') && (f.fileID || f.path); });
        if (_of) { _carryOrig = _of; filesForRun.push(_of); break; }
      }
    }
    // v1.8.126：本轮原表原件（当前上传优先，其次沿用的上轮原表）——落库到 ai.origFile，且落地时决定交付物形态
    const _origForTurn = origTableOf(files) || _carryOrig || null;
    if (_origForTurn) {
      try { wx.setStorageSync('ai.origFile', JSON.stringify({ name: _origForTurn.name || '原表.xlsx', kind: _origForTurn.kind || 'file', fileID: _origForTurn.fileID || '', path: _origForTurn.path || '' })); } catch (eCarry) {}
    }
    // 新对话（没有当前会话）→ 立刻分配会话 id，保证「从第一条消息起」就属于同一个会话、与历史隔离
    if (!currentConvId) currentConvId = convId();
    this._blankNewConv = false;   // v1.8.102：真正发出第一条了，不再是空白新对话
    const cid = currentConvId;
    // 新会话首次出现：先写一条空壳进存储，历史列表立刻能看到它（标题等首条用户消息）
    if (!convOf(cid)) {
      const cur0 = loadConvs();
      cur0.list.push({ id: cid, title: '', time: Date.now(), msgs: [] });
      saveConvs(cur0.list, cid);
    }
    this._bgThinking = this._bgThinking || {};
    this._bgThinking[cid] = { steps: [], draft: '', phase: '', batches: [], thinkLog: [], manualOpen: {} };
    this._genStartedAt = Date.now();
    this._liveSig = '';
    // v1.8.40：★ 即时反馈流水 —— 提交/首轮检索要十几秒，这期间前端先逐条展示「正在做的事」
    //   每条带 at(毫秒)：时间到即出现；带 phase 的与云端真实步骤对齐；云端思考批/正文一到，流水整体让位
    // v1.8.71：★ 8 条即时流水改为「在 40~50 秒内按随机秒数逐条出现」——
    //   原来 0/1.2/2.4/3.6/4.8/6/7.2/9 秒：一发出去 9 秒就把 8 条流水全刷完，然后开始长时间静默干等（截图问题）。
    //   现在把 8 个时间点随机打散铺在 40~50 秒区间（递增、首条 0 秒即亮），流水在整个思考期间慢慢冒，
    //   不再「开头流水刷完 → 后面干等」。
    const _hints = [];
    const _hasFiles = files.length > 0;
    const _isRegen = !!this._pendingRegenCtx;
    const _hintTexts = [
      _hasFiles ? ('收到需求 + ' + files.length + ' 个附件，正在解析…') : '收到需求，正在理解你要配什么…',
      _hasFiles ? '正在解析附件内容…' : '正在读取你的需求要点…',
      '正在核对品牌与品类，确认配单范围…',
      '正在检索知识库（相关经验与规则）…',
      '正在读取商品库与库存…',
      '正在从商品库筛选候选型号…',
      '正在分析需求，设计方案…',
      '正在调用模型思考最优方案…'
    ];
    const _hintPhases = ['', '', '', 'kb', 'stock', 'match', 'think', ''];
    // 随机跨度 40~50 秒：总跨度取 [40000, 50000] 内随机；8 条在该跨度内随机递增（首条 0）
    const _totalSpan = 40000 + Math.floor(Math.random() * 10000);
    // 把「剩余时长」按指数权重随机分成 7 段（每段再加 1.2 秒最小间距），累加得落点 → 末条落在 40~50s 附近。
    // 指数权重 = 间隔长短真实参差（有的 2 秒、有的十几秒），不会看起来像等距计时器。
    const _gapMin = 1200;
    const _gapPool = [];
    for (let _gi = 0; _gi < 7; _gi++) _gapPool.push(-Math.log(1 - Math.random() * 0.999) + 0.2);
    const _poolSum = _gapPool.reduce(function (a, b) { return a + b; }, 0);
    const _spare = Math.max(0, _totalSpan - _gapMin * 7);
    let _acc = 0;
    const _times = [0];
    for (let _gi = 0; _gi < _gapPool.length; _gi++) {
      _acc += _gapMin + (_gapPool[_gi] / _poolSum) * _spare;
      _times.push(Math.round(_acc));
    }
    for (let _hi = 0; _hi < _hintTexts.length; _hi++) {
      const _h = { at: _times[_hi], t: _hintTexts[_hi] };
      if (_hintPhases[_hi]) _h.phase = _hintPhases[_hi];
      _hints.push(_h);
    }
    if (_isRegen) _hints[0] = { at: 0, t: '收到修改意见，正在读取上一版清单…' };
    this.setData({ messages: messages, input: '', inputRows: 1, pendingFiles: [], thinking: true, aiThinking: true, errorTip: '', curConvId: cid, liveSteps: [], liveDraft: '', liveThink: '', liveStepsOpen: false, livePhase: '', livePhaseText: '', liveReply: '', liveConfirms: [], genStopped: false, liveHints: [] });
    // 逐条推进（1.2s 一条）：给用户「AI 正在动」的节奏感；云端真实步骤/思考批一到就自动让位（见 onTick / wxml 条件）
    this._startLiveHints(cid, _hints, 1000);
    persistConv(cid, messages, { thinking: true });
    this._refreshHist(loadConvs().list);
    // v1.6.107：发起新提问 → 强制贴底（之前可能被用户上滑过）
    this.setData({ stickBottom: true });
    this._scrollBottom(true);
    this._scrollBottomAfter(60);

    // 非文本附件：交给云函数解析（fileID → 文本）—— 先调用 aiChat.parseFile
    let filePayload = [];
    try {
      for (let i = 0; i < filesForRun.length; i++) {
        const f = filesForRun[i];
        if (f.fileID) {
          // v1.8.150：CAD 图纸云端解析约 8s，超出客户端 callFunction 3s 上限 → 只传 fileID，
          //   由云端配单任务异步下载并原地解析（进度显示「读取图纸」），客户端零等待。
          if (f.kind === 'cad' || /\.(dwg|dxf)$/i.test(String(f.name || ''))) {
            filePayload.push({ name: f.name, kind: 'cad', text: '', fileID: f.fileID });
          } else {
            const pr = await callFunction('aiChat', { action: 'parseFile', fileID: f.fileID, name: f.name, kind: f.kind });
            // v1.6.160：★ 图片必须把 fileID 一起带给后端 —— 后端要下载图片做 dataURL 交给视觉模型；
            //   之前这里只带 name/kind/text，fileID 丢了 → 后端 `imgFiles.filter(f=>f.fileID)` 为空 → 模型只能看到文件名
            filePayload.push({ name: f.name, kind: pr && pr.kind ? pr.kind : f.kind, text: (pr && pr.text) || '', fileID: f.fileID });
          }
        } else {
          filePayload.push({ name: f.name, kind: f.kind || 'text', text: f.text || '' });
        }
      }
    } catch (e) { filePayload = filesForRun.map(function (f) { return { name: f.name, kind: f.kind || 'text', text: f.text || '', fileID: f.fileID || '' }; }); }

    // 历史（只发 user/assistant 的纯文本，最多 6 条）—— 只取「本会话」的消息，不串历史会话
    // v1.6.152：history 带上上一轮清单（items 简表）→ 用户续问「这套方案改成…」时模型记得配过什么
    const history = messages.filter(function (m) { return m.role === 'user' || m.role === 'assistant'; })
      .slice(-8).map(function (m) {
        const o = { role: m.role, content: m.text || '' };
        if (m.role === 'assistant' && Array.isArray(m.items) && m.items.length) {
          o.items = m.items.slice(0, 30).map(function (it) { return { model: it.model || '', qty: it.qty || 1, brand: it.brand || '', name: it.name || '' }; });
        }
        return o;
      });

    // 界面是否仍停在这个会话（切到历史 / 别的会话后就不再覆盖界面）
    const viewing = () => currentConvId === cid;

    // v1.6.77：来自结果页的「重新生成」—— 带上上次清单/上次回答/修改意见（云端据此改一版，未要求改的行保留）
    const regenCtx = this._pendingRegenCtx || null;
    this._pendingRegenCtx = null;
    try {
      const _sendMode = this._pendingMode || undefined;
    this._pendingMode = '';
    const _confirmNames = this._pendingConfirmNames || [];
    this._pendingConfirmNames = [];
    // v1.8.43：skillId —— 用户手动清掉「不使用技能」时传 '__none__'（后端不套默认）；否则传选中的技能（默认技能已自动选中）
    const _skillPayload = this.data.skillsBuiltin ? '' : (this._skillCleared ? '__none__' : ((this.data.activeSkill && this.data.activeSkill.id) || ''));
    const sub = await ai.submitTask({ message: text, files: filePayload, history: history, regen: regenCtx || undefined, mode: _sendMode, confirmNames: _confirmNames.length ? _confirmNames : undefined, skillId: _skillPayload, sessionId: cid || '' });
      if (!sub || !sub.success) {
        this._finishConv(cid, false, (sub && sub.errMsg) || '提交失败，请重试');
        return;
      }
      // v1.6.39：实时思考 —— 每次 poll 把云端步骤（steps/phase/draft）刷到界面（按会话记录，切走也不丢）
      // v1.6.91：流式回答 —— replyDraft 是模型边生成边写的正文，逐字显示在「正在思考」气泡里；
      //          同时暴露 signal 给「停止生成」按钮
      const signal = {};
      this._genSignal = signal;
      this._genConvId = cid;
      const r = await ai.waitTask(sub.taskId, {
        signal: signal,
        onTick: (p) => {
          if (!p) return;
          if (signal.cancel) return;   // 已点「取消」
          const bg = this._bgThinking[cid] || (this._bgThinking[cid] = { steps: [], draft: '', phase: '', batches: [], thinkLog: [], manualOpen: {} });
          // v1.6.151：steps 里的 think-live（模型思考原文）单独走 liveThink，不混进固定流程
          if (Array.isArray(p.steps)) bg.steps = p.steps.filter(function (st) { return st && st.phase !== 'think-live'; });
          if (typeof p.draft === 'string' && p.draft !== bg.draft) bg.draft = p.draft;
          if (p.phase && p.phase !== bg.phase) bg.phase = p.phase;
          // v1.8.41：检索进度（已读条数 / 当前库）→ 流水里的「正在检索知识库」跟着变「…已读 N 条」
          bg.kbRead = Number(p.kbRead) || 0; bg.kbScopeNow = String(p.kbScopeNow || ''); bg.hbPhase = String(p.hbPhase || '');
          // v1.6.151：不再有板块流水线（autoBlocks 恒空）
          bg.autoPhaseText = '';
          // v1.6.152：待确认的写操作 → 显示「确认继续」按钮
          if (Array.isArray(p.pendingConfirms)) {
            bg.confirms = p.pendingConfirms.map(function (x) { return { name: String((x && x.name) || ''), label: String((x && x.name) || '写操作') }; });
          }
          // 流式正文 / 思考原文（模型 reasoning 原文）
          // v1.6.152：replyDraft 清空（新一轮开始/被子任务重置）时也要同步清，避免残留上一段的乱码
          if (typeof p.replyDraft === 'string') bg.reply = p.replyDraft;
          if (typeof p.thinkingDraft === 'string' && p.thinkingDraft) bg.think = p.thinkingDraft;
          // v1.6.153：思考流水分批 —— 后端 thinkLog → 前端 batches（当前批展开、上一批自动折叠）
          if (Array.isArray(p.thinkLog)) {
            bg.thinkLog = p.thinkLog;
            // v1.6.155：★ 尊重手动操作 —— bg.manualOpen[id] = true/false 记住用户手动展开/收起过的批；
            //   手动展开的批不再被自动收起，手动收起的批不再被自动展开；只有没被手动动过的批才走自动逻辑。
            const manualOpen = bg.manualOpen || (bg.manualOpen = {});
            const prevBatches = bg.batches || [];
            const prevOpenIdx = bg.autoOpenIdx;
            bg.batches = normalizeLiveBatches(p.thinkLog).map(function (b) {
              const m = manualOpen[b.id];
              if (m === true || m === false) return Object.assign({}, b, { open: m });   // 手动过的：保持用户的选择
              const prev = prevBatches.find(function (x) { return x && x.id === b.id; });
              return Object.assign({}, b, { open: prev ? !!prev.open : false });       // 没手动过的：沿用上一轮自动逻辑的结果
            });
            // 自动展开「当前批」：最后一个 running 批；没有 running 就最后一批 —— 用户手动收起的批不自动展开
            let openIdx = -1;
            for (let bi = bg.batches.length - 1; bi >= 0; bi--) { if (bg.batches[bi].status === 'running') { openIdx = bi; break; } }
            if (openIdx < 0 && bg.batches.length) openIdx = bg.batches.length - 1;
            if (openIdx >= 0) {
              const target = bg.batches[openIdx];
              if (manualOpen[target.id] !== false) target.open = true;
            }
            // 自动折叠「上一批」：上一轮自动展开过的批（prevOpenIdx）如果换成了别的当前批 → 自动收起；
            //   但用户手动展开过的批（manualOpen[id] === true）永远不收
            if (typeof prevOpenIdx === 'number' && prevOpenIdx >= 0 && prevOpenIdx !== openIdx) {
              const oldB = prevBatches[prevOpenIdx];
              if (oldB && manualOpen[oldB.id] !== true) {
                const nb = bg.batches.find(function (x) { return x && x.id === oldB.id; });
                if (nb && manualOpen[nb.id] !== true) nb.open = false;
              }
            }
            // 兜底：除当前批外，所有「自动展开且没被手动展开过」的批都收起（不影响用户手动展开的）
            bg.batches.forEach(function (b, i) {
              if (i === openIdx) return;
              if (manualOpen[b.id] === true) b.open = true;
            });
            bg.autoOpenIdx = openIdx;
            bg.batchesSig = bg.batches.map(function (b) { return b.id + b.status + b.open + b.text.length; }).join(',');
          }
          if (viewing()) {
            // v1.8.40：云端已经有真实思考批/正文/草稿 → 即时反馈流水让位（wxml 也会按条件隐藏）
            if ((bg.batches && bg.batches.length) || bg.reply || bg.draft) {
              try { this._stopLiveHints(); this.setData({ liveHints: [] }); } catch (eH0) {}
            }
            const prevReply = this.data.liveReply || '';
            // v1.6.152：实时正文先清洗，半截 JSON / 代码围栏不显示成乱码
            const nextReply = cleanLiveReply(bg.reply || '');
            const grew = nextReply.length !== prevReply.length;
            // v1.6.107：思考步骤数 / 阶段 / 草稿变化也算「内容变了」（思考块变高也要滚底）
            const prevSig = (this._liveSig || '');
            const nextSig = (bg.steps || []).length + '|' + (bg.phase || '') + '|' + ((bg.draft || '').length) + '|' + ((bg.think || '').length);
            const sigChanged = nextSig !== prevSig;
            this._liveSig = nextSig;
            // v1.8.40：云端思考批/步骤已到 → 即时反馈流水隐藏（wxml 条件已处理，这里顺带把定时器停掉）；
            //   否则按步骤/阶段把流水逐条点亮，让「正在做哪一步」始终有反馈（不是只有一句「正在分析」）
            this._syncLiveHints(bg, nextReply);
            this.setData({ liveSteps: bg.steps, liveDraft: bg.draft, liveThink: bg.think || '', livePhase: bg.phase, livePhaseText: phaseLabelOf(bg), liveReply: nextReply, liveConfirms: bg.confirms || [], liveBatches: bg.batches || [] });
            // v1.6.94：流式回答「往上走」—— 内容变长就把对话流滚到底，让最新一行贴着输入框上方，
            //   整块回答随文字增加自然向上生长（不是另做一个固定卡片）
            // v1.6.107：正文变长或思考步骤/阶段变化 → 跟着滚底（且流式期间持续兜底滚，不依赖 grew 判断）
            if (grew || sigChanged || this.data.thinking) this._scrollAfterGrow();
          } else {
            // 后台会话：把进度同步进会话记录，历史列表「思考中」回来能续看
            persistConv(cid, this._msgsOf(cid), { thinking: true, liveSteps: bg.steps, livePhase: bg.phase });
          }
        }
      });
      if (signal.cancel || (r && r.status === 'stopped')) return;   // 已「停止生成」→ 丢弃结果（stopGen 已收尾）
      if (r && r.status === 'done' && r.result) {
        const res = r.result;
        const startedAt = this._genStartedAt || 0;
        const items = (res.items || []).map(function (it) { return Object.assign({}, it, { qty: it.qty || 1 }); });
        const bg = this._bgThinking[cid] || {};
        const aMsg = {
          id: nextId(), role: 'assistant',
          text: res.reply || '',
          // v1.6.160：notice（⚠️/❌ 提示，如「图片没读到」）单独带出；模板顶层不渲染 reply 正文，但 notice 要显示
          notice: String(res.notice || ''),
          items: items,
          // v1.6.156：配单思路 / 备选型号（写进表格，回看也需要）—— 老回答没有这两个字段时为空
          strategy: String(res.strategy || ''),
          alternatives: Array.isArray(res.alternatives) ? res.alternatives : [],
          showStrategy: false, showAlts: false,
          // v1.6.39：保留本条回答的思考步骤与模型思考（可回看）；并带「产物入口」数据
          // v1.6.151：思考过程（模型原文）默认展开；固定流程（steps）默认折叠
          steps: (bg.steps || []).filter(function (st) { return st && st.phase !== 'think-live'; }),
          thinking: res.thinking || '',
          // v1.6.153：思考流水分批（回看时全部收起成标题+概括，点开看该批思考原文）
          batches: normalizeLiveBatches(res.thinkLog || (bg && bg.thinkLog) || []).map(function (b) { return Object.assign({}, b, { open: false }); }),
          generating: false, showSteps: false, showThink: false, showArtifacts: false,
          kbSources: res.kbSources || [],
          // v1.6.140：降级答复（模型超时兜底）不显示模型标签，标注「降级」给用户看
          degraded: !!res.degraded,
          // v1.6.141：轻量模式第一段 —— 板块骨架卡片（点一块 → 带着这块的 q 再发一次出清单）
          skeleton: !!res.skeleton,
          blocks: Array.isArray(res.blocks) ? res.blocks : [],
          // v1.6.141：回答赞 / 踩（v1.6.132 曾删掉，用户要求恢复并把数据接到后台表现看板）
          fb: '',
          modelSource: res.modelSource || '',
          modelName: res.modelName || '',
          // v1.6.37：回答标注带模型名（「我的模型 · deepseek-flash」）
          // v1.6.71：本地固定话术（没调模型）不显示模型标签
          modelLabel: (!!res.degraded ? '' : (res.modelSource ? ((res.modelSource === 'my' ? '我的模型' : res.modelSource === 'company' ? '公司模型' : '平台模型') + (res.modelName ? ' · ' + res.modelName : '')) : '')),
          // v1.6.91：追问建议（基于本次回答自动生成 3 条，点击直接发送）
          followUps: res.followUps || [],
          // v1.8.10：规则/偏好录入 → 由前端向 aiConfig 请求生成待确认知识沉淀候选
          ruleAsk: !!res.ruleAsk,
          ruleText: String(res.ruleText || ''),
          rulePrinciple: String(res.rulePrinciple || ''),
          ruleScopeHint: String(res.ruleScopeHint || ''),
          // v1.8.42：技能调用留痕 —— 存进消息（回看也能看出这条回答用了哪个技能）
          skillsUsed: Array.isArray(res.skillsUsed) ? res.skillsUsed : [],
          // v1.8.45：AI 意图路由结果（rule/relation/kb/quote）→ 对话里显示「已识别为…」
          routeKind: String(res.routeKind || ''),
          relationAuto: res.relationAuto || null,
          ruleAutoSaved: !!res.ruleAutoSaved,
          // v1.8.46：技能模式（按技能工作流执行时的本轮阶段 / 是否停在确认点）
          skillMode: !!res.skillMode,
          skillStage: String(res.skillStage || ''),
          skillAtGate: !!res.skillAtGate,
          // v1.6.141：这条回答用哪个模型产的（供「赞/踩」上报与模型表现看板关联）
          modelUsed: res.modelName || '',
          // v1.8.48：任务 ID —— 反馈归因时反查本次命中的知识/规则/技能快照
          taskId: String(sub.taskId || ''),
          // v1.6.95：思考/生成耗时（毫秒）→ 在「思考过程（N 步）」后面显示「· x 秒」
          costMs: (typeof res.costMs === 'number' && res.costMs > 0) ? res.costMs : (this._genStartedAt ? Math.max(0, Date.now() - this._genStartedAt) : 0),
          costText: (function () { const ms = (typeof res.costMs === 'number' && res.costMs > 0) ? res.costMs : (startedAt ? Math.max(0, Date.now() - startedAt) : 0); if (!ms) return ''; const sec = ms / 1000; return sec < 10 ? sec.toFixed(1) : String(Math.round(sec)); })()
        };
        // v1.6.160：★ 只有思考没有结论（模型没给正文、也没清单）→ 补一条可读提示，别让卡片看起来「只有思考」
        if (!String(aMsg.text || '').trim() && !items.length && !aMsg.notice && !aMsg.degraded) {
          aMsg.notice = '这次只产出了思考过程、没有给出结论（可能被截断或模型没返回正文）。请点「↻ 重新问」再试一次，或换一个响应更快的模型。';
        }
        // v1.8.126：★ 本轮带原表（上传/沿用）且没要求「另出一张」→ 交付物是「原表增补我们的列」：
        //   不再自动生成一张新的「配单清单_xxx.xlsx」（用户实证：点了文件只得到一张新表，原表行没了）。
        //   这里把原件挂到消息上；点文件时进结果页由 SheetJS 读原表 → 右侧追加我们四列（exportReplaced）。
        if (items.length && _origForTurn && !isSeparateAskText(text)) {
          const _of2 = { name: _origForTurn.name || '原表.xlsx', path: _origForTurn.path || '', fileID: _origForTurn.fileID || '' };
          aMsg.origFile = _of2;
          aMsg.exported = { orig: true, name: mergedNameOf(_of2.name), path: '', fileID: _of2.fileID || '' };
          aMsg.artifacts = artifactsOf(aMsg);
        } else if (items.length) {
          // v1.6.156：★ 有清单就自动生成表格文件（不用点导出）—— 把文件信息挂到这条消息上，消息里直接出现「📄 配单清单_xxx.xlsx」可点开
          try {
            const ex = this._buildXlsxForMsg(aMsg);
            if (ex) { aMsg.exported = ex; aMsg.artifacts = artifactsOf(aMsg); }
          } catch (eAutoX) {}
        }
        const nextMsgs = this._msgsOf(cid).concat([aMsg]);
        persistConv(cid, nextMsgs, { thinking: false, liveSteps: [], livePhase: '', liveDraft: '' });
        if (viewing()) {
          this.setData({ messages: attachRich(nextMsgs), thinking: false, aiThinking: false, liveSteps: [], liveDraft: '', liveThink: '', livePhase: '', livePhaseText: '', liveReply: '', liveConfirms: [], liveBatches: [], liveHints: [], genStopped: false });
          this._proposeRuleForMsg(aMsg);
          this._genSignal = null; this._genConvId = ''; this._genStartedAt = 0;
          // v1.6.105：回答落地只滚一次（等列表布局稳定后再滚，避免先滚到旧高度再被拉回 → 弹一下）
          // v1.6.129：落地内容变高（正文 + 清单 + 参数行）→ 改多拍兜底滚底 + 重置贴底（回答框始终贴着输入框上方）
          this._scrollBottomAfterLanding();
        }
        this._finishConv(cid, true);
      } else {
        // v1.6.140：任务以 error 结束（模型慢/超时）—— 不再只弹一条红字，把云端错误转成一条可读的助手消息
        //   （含下一步怎么做），用户仍可接着点「重新问」或改需求
        const emsg = (r && r.error) || '生成失败，请重试';
        const fMsg = {
          id: nextId(), role: 'assistant', text: emsg, items: [], steps: [], thinking: '',
          generating: false, showSteps: false, showArtifacts: false, kbSources: [],
          degraded: true, modelSource: '', modelName: '', modelLabel: '', followUps: [],
          costMs: (this._genStartedAt ? Math.max(0, Date.now() - this._genStartedAt) : 0), costText: ''
        };
        const errMsgs = this._msgsOf(cid).concat([fMsg]);
        persistConv(cid, errMsgs, { thinking: false, liveSteps: [], livePhase: '', liveDraft: '' });
        if (viewing()) {
          this.setData({ messages: attachRich(errMsgs), thinking: false, aiThinking: false, liveSteps: [], liveDraft: '', liveThink: '', livePhase: '', livePhaseText: '', liveReply: '', liveConfirms: [], liveBatches: [], liveHints: [], genStopped: false });
          this._genSignal = null; this._genConvId = ''; this._genStartedAt = 0;
          this._scrollBottomAfterLanding();
        }
        this._finishConv(cid, true);
      }
    } catch (e) {
      this._finishConv(cid, false, (e && e.message) || '网络异常，请重试');
    }
  },

  // v1.6.141：轻量模式 —— 点板块卡片：把该块的细化需求（block.q）当普通消息发出，走完整出清单流程
  tapBlock(e) {
    const q = String(e.currentTarget.dataset.q || '').trim();
    if (!q) return;
    if (this.data.thinking) { wx.showToast({ title: '正在生成中，稍等一下', icon: 'none' }); return; }
    const inp = this.selectComponent('#aiInput');
    // 放大到输入框让用户可见可改，然后自动发送（等效于用户点一下把 q 发出去）
    this.setData({ inputText: q, hasInput: true });
    this._pendingMode = 'full';
    try { if (inp && inp.setData) inp.setData({ value: q, hasValue: true }); } catch (eB) {}
    setTimeout(() => { this.sendMessage && this.sendMessage(); }, 60);
  },

  // v1.6.141：回答赞 / 踩（点第二次取消）—— 落 config/aiFeedback，超管在模型表现里可见
  rateMsg(e) {
    const id = e.currentTarget.dataset.id;
    const val = e.currentTarget.dataset.val === 'down' ? 'down' : 'up';
    const msgs = this.data.messages || [];
    const idx = msgs.findIndex(function (m) { return m.id === id; });
    if (idx < 0) return;
    const cur = msgs[idx];
    const next = (cur.fb === val) ? '' : val;
    const key = 'messages[' + idx + '].fb';
    this.setData({ [key]: next });
    // 同步到会话存储（切走再回来仍记得）
    try {
      const cid = cur.convId || this.data.convId || '';
      if (cid) {
        const list = this._msgsOf(cid).map(function (m) { return m.id === id ? Object.assign({}, m, { fb: next }) : m; });
        persistConv(cid, list, {});
      }
    } catch (eP) {}
    if (!next) return;
    try {
      const ai = require('../../services/ai');
      if (ai && typeof ai.feedback === 'function') {
        let q = '';
        for (let _j = idx - 1; _j >= 0; _j--) { if (msgs[_j] && msgs[_j].role === 'user') { q = String(msgs[_j].text || ''); break; } }
        ai.feedback({ msgId: id, taskId: cur.taskId || '', value: next, model: cur.modelUsed || cur.modelName || '', question: q }).catch(function () {});
      }
    } catch (eF) {}
    wx.showToast({ title: next === 'up' ? '感谢反馈' : '已记录，会用于改进', icon: 'none' });
  },

  // v1.6.132：产物入口按「实际有什么列什么」分发（目前只有 📊 表格）
  onArtifactTap(e) {
    const act = e.currentTarget.dataset.act;
    if (act === 'exportItems') {
      // v1.6.157：产物列表点文件名 → 直接打开已生成的文件；没生成过/已失效 → 现场生成（唯一入口）
      const id = e.currentTarget.dataset.id;
      const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
      if (msg && msg.exported && msg.exported.path) return this.openExported(e);
      return this.exportItems(e);
    }
    if (act === 'exportSkillTables') {
      const id = e.currentTarget.dataset.id;
      const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
      if (msg && msg.exportedSkill && msg.exportedSkill.path) {
        wx.openDocument({ filePath: msg.exportedSkill.path, fileType: 'xlsx', showMenu: true, fail: () => wx.showToast({ title: '已生成，请在聊天文件中打开', icon: 'none' }) });
        return;
      }
      return this.exportSkillTables(e);
    }
  },
  // v1.8.59：技能交付物（Markdown 表格）→ 导出 xlsx（每张表一个 sheet）
  async exportSkillTables(e) {
    const id = e.currentTarget.dataset.id;
    const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
    if (!msg) return;
    const tables = extractMdTables(msg.text);
    if (!tables.length) { wx.showToast({ title: '这条回答里没有表格', icon: 'none' }); return; }
    try {
      const ex = buildSkillTablesXlsx(msg);
      if (!ex) { wx.showToast({ title: '导出引擎不可用，请升级后重试', icon: 'none' }); return; }
      try {
        const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { exportedSkill: ex }) : m; });
        this.setData({ messages: msgs });
        persistMessages(msgs);
      } catch (eS) {}
      wx.openDocument({ filePath: ex.path, fileType: 'xlsx', showMenu: true, fail: () => wx.showToast({ title: '已生成，请在聊天文件中打开', icon: 'none' }) });
    } catch (err) { wx.showToast({ title: '导出失败：' + ((err && err.message) || '未知原因').slice(0, 20), icon: 'none' }); }
  },
  // v1.8.0：把一条回答的清单生成 .xlsx —— 三个独立工作表：
  //   sheet1「配单清单」：品牌/类别/型号/参数/数量/单价/小计/备注 + 合计
  //   sheet2「配单思路」：strategy 全文（独立成表，不再挤在主表表尾）
  //   sheet3「替换型号」：备选型号（可替换）+ 用户在卡片里实际点击完成的替换记录 swaps
  //   返回 { path, name }；失败返回 null。exportItems（手动点）与自动生成共用。
  _buildXlsxForMsg(msg) {
    msg = msg || {};
    const items = msg.items || [];
    if (!items.length) return null;
    let XL = null;
    try { XL = require('../../utils/xlsx-lite.js'); } catch (err) { XL = null; }
    if (!XL || typeof XL.buildSheets !== 'function') return null;
    const head = ['品牌', '类别', '型号', '参数', '数量', '单价', '小计', '备注'];
    const rows = [head.map(function (h) { return { v: h, s: 'head' }; })];
    let total = 0;
    items.forEach(function (it) {
      const up = it.price ? (it.price.wholesalePrice != null ? it.price.wholesalePrice : it.price.unitPrice) : null;
      const qty = Number(it.qty) || 1;
      const sub = up != null ? Math.round(up * qty * 100) / 100 : null;
      if (sub != null) total += sub;
      const note = String(it.note || it.reason || '');
      rows.push([
        { v: it.brand || '' }, { v: itemCategoryText(it) }, { v: it.model || '' }, { v: itemParamText(it) },
        { v: qty }, { v: up != null ? up : '' }, { v: sub != null ? sub : '' }, { v: note }
      ]);
    });
    if (total > 0) {
      rows.push([{ v: '合计', s: 'head' }, { v: '' }, { v: '' }, { v: '' }, { v: '' }, { v: '' }, { v: Math.round(total * 100) / 100, s: 'head' }, { v: '' }]);
    }
    const sheets = [{
      name: '配单清单',
      cols: [{ wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 44 }, { wch: 8 }, { wch: 12 }, { wch: 12 }, { wch: 26 }],
      heights: { 0: 26 },
      rows: rows
    }];
    // sheet2：配单思路（独立工作表）—— v1.8.5：按句/46 字拆行，列宽收窄，避免一行到头不好看
    const strategyRows = [[{ v: '配单思路', s: 'head' }]];
    const strategyHeights = { 0: 26 };
    const strategy = String(msg.strategy || '').trim();
    if (strategy) {
      const lines = [];
      strategy.split(/\r?\n/).forEach(function (para) {
        let buf = '';
        const flush = function () {
          const t = buf.trim(); buf = '';
          if (!t) return;
          for (let k = 0; k < t.length; k += 46) lines.push(t.slice(k, k + 46));
        };
        for (let i = 0; i < para.length; i++) {
          buf += para[i];
          if (/[。；;！!？?]/.test(para[i])) flush();
        }
        flush();
      });
      lines.forEach(function (line, i) { strategyRows.push([{ v: line }]); strategyHeights[i + 1] = 24; });
    } else strategyRows.push([{ v: '本次未生成配单思路' }]);
    sheets.push({ name: '配单思路', cols: [{ wch: 56 }], heights: strategyHeights, rows: strategyRows });
    // sheet3：替换型号（备选型号 + 实际替换记录）
    const altHead = ['类型', '替换清单型号', '型号', '品牌', '类别', '数量', '单价', '原因 / 适用条件', '状态'];
    const altRows = [altHead.map(function (h) { return { v: h, s: 'head' }; })];
    const swaps = Array.isArray(msg.swaps) ? msg.swaps : [];
    swaps.forEach(function (s) {
      altRows.push([
        { v: '已替换' }, { v: s.from || '' }, { v: s.to || '' }, { v: s.brand || '' }, { v: s.category || '' },
        { v: s.qty || 1 }, { v: s.refPrice != null ? s.refPrice : '' },
        { v: s.reason || '用户在清单卡片中选用备选型号' }, { v: '已采用' }
      ]);
    });
    const alts = Array.isArray(msg.alternatives) ? msg.alternatives : [];
    alts.forEach(function (a) {
      altRows.push([
        { v: '备选型号（可替换）' }, { v: a.forModel || '' }, { v: a.model || '' }, { v: a.brand || '' }, { v: a.category || '' },
        { v: a.qty || 1 }, { v: a.refPrice != null ? a.refPrice : '' }, { v: a.reason || '' }, { v: '点击备选可一键替换' }
      ]);
    });
    if (altRows.length === 1) altRows.push([{ v: '本次无备选型号' }]);
    sheets.push({ name: '替换型号', cols: [{ wch: 20 }, { wch: 22 }, { wch: 22 }, { wch: 10 }, { wch: 14 }, { wch: 8 }, { wch: 12 }, { wch: 40 }, { wch: 20 }], heights: { 0: 26 }, rows: altRows });
    const b64 = XL.buildSheets({ sheets: sheets });
    if (!b64) return null;
    const swapCount = Array.isArray(msg.swaps) ? msg.swaps.length : 0;
    const fn = '配单清单_' + (swapCount ? ('已替换' + swapCount + '处_') : '') + Date.now() + '.xlsx';
    const path = wx.env.USER_DATA_PATH + '/' + fn;
    wx.getFileSystemManager().writeFileSync(path, b64, 'base64');
    return { path: path, name: fn };
  },
  // v1.8.0：点「备选型号」行 → 把清单里 forModel 那一行真正替换成这个备选型号
  //   · 同步品牌/类别/参数/参考价/名称（优先取备选自带字段，缺的从商品缓存按型号补齐）
  //   · 记入 msg.swaps，重算工作簿三张表，并把这次替换沉淀为训练样本
  applyAlternative(e) {
    const d = e.currentTarget.dataset || {};
    const id = String(d.id || '');
    const ai = Number(d.ai);
    const msgs = this.data.messages || [];
    const idx = msgs.findIndex(function (m) { return String(m.id) === id; });
    if (idx < 0) return;
    const msg = msgs[idx];
    const alt = msg && Array.isArray(msg.alternatives) && msg.alternatives[ai];
    if (!alt || !alt.model) return;
    if (!msg.items || !msg.items.length) return;
    const target = String(alt.forModel || '').trim().toUpperCase();
    let rowIdx = -1;
    if (target) {
      for (let i = 0; i < msg.items.length; i++) {
        if (String(msg.items[i].model || '').trim().toUpperCase() === target) { rowIdx = i; break; }
      }
    }
    if (rowIdx < 0) {
      wx.showToast({ title: '未找到可替换的清单行：' + (alt.forModel || '未指定'), icon: 'none' });
      return;
    }
    // 从本地商品缓存补齐备选型号的商品库事实（避免替换后参数/价格变空）
    const info = this._lookupProductByModel(alt.model) || {};
    const fromItem = msg.items[rowIdx];
    const infoPrice = info && info.price ? (info.price.wholesalePrice != null ? info.price.wholesalePrice : info.price.unitPrice) : null;
    const up = alt.refPrice != null ? alt.refPrice : (infoPrice != null ? infoPrice : (fromItem.price ? fromItem.price.unitPrice : null));
    const nextItem = Object.assign({}, fromItem, {
      model: alt.model,
      brand: alt.brand || info.brand || fromItem.brand || '',
      category: alt.category || info.category || fromItem.category || '',
      name: info.name || alt.name || '',
      matched: info.matched !== undefined ? info.matched : (!!info.name || !!alt.brand || !!alt.category),
      paramsText: info.paramsText || alt.paramsText || fromItem.paramsText || '',
      price: up != null ? (Object.assign({}, fromItem.price || {}, { unitPrice: up })) : fromItem.price,
      note: '已由 ' + fromItem.model + ' 替换为 ' + alt.model + (alt.reason ? '（' + alt.reason + '）' : '')
    });
    const nextItems = msg.items.slice();
    nextItems[rowIdx] = nextItem;
    const swap = { from: fromItem.model, to: alt.model, qty: nextItem.qty || 1, brand: nextItem.brand, category: nextItem.category, refPrice: up, reason: alt.reason || '' };
    const nextMsg = Object.assign({}, msg, {
      items: nextItems,
      swaps: (msg.swaps || []).concat([swap]),
      notice: '已将清单中的 ' + fromItem.model + ' 替换为 ' + alt.model + '；表格已同步更新。'
    });
    let ex = null;
    try { ex = this._buildXlsxForMsg(nextMsg); } catch (eX) { ex = msg.exported || null; }
    if (ex) nextMsg.exported = ex;
    nextMsg.artifacts = artifactsOf(nextMsg);
    const nextMsgs = msgs.slice();
    nextMsgs[idx] = nextMsg;
    this.setData({ messages: nextMsgs });
    persistMessages(nextMsgs); // v1.8.5：立刻写回本地会话，重进对话后仍是替换后的清单与产物
    // v1.8.1：把「原问题 + 原推荐行 + 备选事实 + 同单上下文」交给云端理解意图，
    //   由云函数按 openid 反查权限后写入平台 / 本公司知识库（普通用户静默跳过）
    let question = '';
    for (let j = idx - 1; j >= 0; j--) {
      if (msgs[j] && msgs[j].role === 'user') { question = String(msgs[j].text || '').trim(); break; }
    }
    const context = nextItems.slice(0, 12).map(function (x) {
      return { model: x.model || '', brand: x.brand || '', category: itemCategoryText(x) || '', qty: x.qty || 1 };
    });
    this._recordReplacement({
      from: fromItem, to: nextItem, fromModel: fromItem.model, toModel: alt.model,
      altReason: alt.reason || '', question: question, context: context, msgId: id
    }).then(function (res) {
      if (!res || !res.success) return;
      let tip = '';
      const patch = {};
      if (res.pending && res.id) {
        // v1.8.11：候选推送目标库管理员审；普通用户只显示已推送提示，管理员可就地确认或在审阅页堆叠卡审
        const _canRv = res.canReview !== false;
        const _pushLb = String(res.pushedToLabel || '管理员');
        tip = _canRv
          ? (' 已从这次替换提炼出一条知识候选（' + (res.scopeName || '') + '），请点下方「确认写入」或到知识沉淀审阅处理。')
          : (' 已从这次替换提炼出一条知识候选，并推送给' + _pushLb + '审核，管理员采用后才会写入知识库。');
        patch.kbPending = {
          id: String(res.id), status: 'pending',
          scopeName: String(res.scopeName || ''), title: String(res.title || '').slice(0, 80),
          principle: String(res.principle || '').slice(0, 400),
          fromModel: String(res.fromModel || ''), toModel: String(res.toModel || ''),
          canReview: _canRv, pushedToLabel: _pushLb
        };
      } else if (!res.skipped && res.scopeName) {
        tip = ' 替换意图已理解并沉淀至' + res.scopeName + '（约 10 秒内生效）。';
      } else if (res.skipped && /公司知识库上传未开放/.test(res.reason || '')) {
        tip = ' 本次替换未沉淀：公司知识库上传未开放，请超管开启后再试。';
      }
      if (!tip && !patch.kbPending) return;
      const cur = this.data.messages || [];
      const k = cur.findIndex(function (m) { return String(m.id) === id; });
      if (k < 0) return;
      if (tip) patch.notice = (cur[k].notice || '') + tip;
      const updated = cur.slice();
      updated[k] = Object.assign({}, cur[k], patch);
      this.setData({ messages: updated });
      persistMessages(updated);
    }.bind(this));
    wx.showToast({ title: '已替换为 ' + alt.model, icon: 'none' });
  },
  // 在本地商品缓存里按型号找商品事实（只做读取，不触发网络请求）
  _lookupProductByModel(model) {
    const key = String(model || '').trim().toUpperCase();
    if (!key) return {};
    try {
      const all = wx.getStorageSync('ai.products') || wx.getStorageSync('products') || [];
      const arr = Array.isArray(all) ? all : (Array.isArray(all.list) ? all.list : []);
      const hit = arr.find(function (p) { return String(p && (p.model || p.code || p.name) || '').trim().toUpperCase() === key; });
      return hit || {};
    } catch (e) { return {}; }
  },
  // v1.8.1：把一次替换的完整上下文送云端理解意图 → 按权限写入对应知识库
  _recordReplacement(d) {
    d = d || {};
    try {
      const ai = require('../../services/ai');
      if (ai && typeof ai.trainSample === 'function') {
        const from = d.from || {}, to = d.to || {};
        return Promise.resolve(ai.trainSample({
          question: d.question || '',
          fromModel: d.fromModel || from.model || '',
          toModel: d.toModel || to.model || '',
          from: {
            model: from.model || '', brand: from.brand || '',
            category: itemCategoryText(from) || '',
            paramsText: typeof itemParamText === 'function' ? itemParamText(from) : '',
            note: from.note || ''
          },
          to: {
            model: to.model || '', brand: to.brand || '',
            category: itemCategoryText(to) || '',
            paramsText: typeof itemParamText === 'function' ? itemParamText(to) : ''
          },
          altReason: d.altReason || '',
          context: d.context || [],
          msgId: d.msgId || ''
        })).catch(function () { return null; });
      }
    } catch (e) {}
    return Promise.resolve(null);
  },
  // v1.8.14：刷新当前会话里「待审核」的知识沉淀候选状态（管理员审完 → 采用/丢弃）
  _refreshKbPendingStatus() {
    const msgs = this.data.messages || [];
    const ids = [];
    msgs.forEach(function (m) { if (m && m.kbPending && m.kbPending.id && m.kbPending.status === 'pending') ids.push(String(m.kbPending.id)); });
    if (!ids.length) return;
    let ai = null;
    try { ai = require('../../services/ai'); } catch (e) {}
    if (!ai || typeof ai.kbPendingStatus !== 'function') return;
    Promise.resolve(ai.kbPendingStatus(ids)).then(function (res) {
      if (!res || !res.success || !res.statuses) return;
      const cur = this.data.messages || [];
      let changed = false;
      const updated = cur.map(function (m) {
        if (!m || !m.kbPending || !m.kbPending.id) return m;
        const st = res.statuses[String(m.kbPending.id)];
        if (!st || !st.status || st.status === 'pending') return m;
        changed = true;
        return Object.assign({}, m, { kbPending: Object.assign({}, m.kbPending, { status: st.status, statusLabel: st.statusLabel || (st.status === 'approved' ? '已采用写入' : '已丢弃') }) });
      });
      if (!changed) return;
      this.setData({ messages: updated });
      try { persistMessages(updated); } catch (e) {}
    }.bind(this)).catch(function () {});
  },
  // v1.8.7：人工确认 / 忽略「知识沉淀候选」—— 未点确认前云端不会写入知识库
  // v1.8.10：规则/偏好录入回答落地后 → 按操作者权限生成「待确认 · 知识沉淀」候选（不直接写库）
  _proposeRuleForMsg(msg) {
    if (!msg || !msg.ruleAsk || !msg.ruleText) return;
    // v1.8.45：规则类已自动写入「配单规则库」并生效 → 不再重复生成「知识沉淀待确认」卡片
    if (msg.ruleAutoSaved) return;
    let ai = null;
    try { ai = require('../../services/ai'); } catch (eR) {}
    if (!ai || typeof ai.proposeRule !== 'function') return;
    const id = String(msg.id || '');
    Promise.resolve(ai.proposeRule({ question: msg.ruleText, principle: msg.rulePrinciple || '', scopeHint: msg.ruleScopeHint || '' })).then(function (res) {
      if (!res || !res.success) return;
      const cur = this.data.messages || [];
      const k = cur.findIndex(function (m) { return String(m.id) === id; });
      if (k < 0) return;
      const updated = cur.slice();
      const patch = {};
      if (res.pending && res.id) {
        patch.kbPending = {
          id: res.id, status: 'pending', title: res.title || '',
          principle: res.principle || msg.rulePrinciple || msg.ruleText,
          scopeName: res.scopeName || '',
          canReview: res.canReview !== false,
          pushedToLabel: res.pushedToLabel || (res.scope === 'company' ? '公司管理员' : '超管')
        };
        if (res.canReview === false) {
          patch.notice = '已推送' + (patch.kbPending.pushedToLabel) + '审核：管理员在「通用设置 → AI 知识库 → 知识沉淀审阅」采用后才会入库，历史记录会留存。';
        }
      } else if (res.skipped && res.reason) {
        patch.notice = String(cur[k].notice || '') + ' ' + res.reason + '。';
      }
      if (!Object.keys(patch).length) return;
      updated[k] = Object.assign({}, cur[k], patch);
      this.setData({ messages: updated });
      persistMessages(updated);
    }.bind(this)).catch(function () {});
  },
  handleKbPending(e) {
    const d = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const id = String(d.id || '');
    const approve = d.approve === 'true' || d.approve === true;
    const msgId = String(d.msgId || '');
    if (!id) return;
    let ai = null;
    try { ai = require('../../services/ai'); } catch (eR) {}
    if (!ai || typeof ai.confirmLearn !== 'function') { wx.showToast({ title: '确认入口不可用', icon: 'none' }); return; }
    wx.showLoading({ title: approve ? '写入中…' : '处理中…', mask: true });
    Promise.resolve(ai.confirmLearn(id, approve)).then(function (res) {
      try { wx.hideLoading(); } catch (eH) {}
      if (!res || !res.success) {
        wx.showToast({ title: String((res && res.errMsg) || '操作失败').slice(0, 14), icon: 'none' });
        return;
      }
      wx.showToast({ title: approve ? ('已写入' + (res.scopeName || '知识库')) : '已忽略', icon: 'none' });
      const cur = this.data.messages || [];
      const k = cur.findIndex(function (m) { return String(m.id) === msgId; });
      if (k < 0) return;
      const updated = cur.slice();
      const p = Object.assign({}, cur[k].kbPending || {}, { status: approve ? 'approved' : 'ignored' });
      const notice = String(cur[k].notice || '') + (approve
        ? (' 知识候选已确认写入' + (res.scopeName || '知识库') + '。')
        : ' 已忽略本次知识沉淀候选，未写入知识库。');
      updated[k] = Object.assign({}, cur[k], { kbPending: p, notice: notice.slice(0, 600) });
      this.setData({ messages: updated });
      persistMessages(updated);
    }.bind(this)).catch(function () {
      try { wx.hideLoading(); } catch (eH) {}
      wx.showToast({ title: '操作失败，请稍后重试', icon: 'none' });
    });
  },
  // v1.6.156：点「已生成：xxx.xlsx」→ 直接打开已生成的表格文件
  openExported(e) {
    const id = e.currentTarget.dataset.id;
    const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
    const ex = msg && msg.exported;
    // v1.8.126：原表增补交付物（点文件时才生成）→ 去结果页读原表并追加我们的列
    if (ex && ex.orig) return this.exportMerged(e);
    if (!ex || !ex.path) { this.exportItems(e); return; }
    wx.openDocument({ filePath: ex.path, fileType: 'xlsx', showMenu: true, fail: function () { wx.showToast({ title: '文件已过期，请重新生成', icon: 'none' }); } });
  },

  // v1.6.97：重答 —— 把这条回答对应的原问题【放回输入框】（不自动发送、不删历史），
  //   用户看/改完再点发送；已经发过的问题保留在对话里（不消除）
  regenReply(e) {
    if (this.data.thinking) { wx.showToast({ title: '正在思考中，稍后再试', icon: 'none' }); return; }
    const id = e.currentTarget.dataset.id;
    const msgs = this.data.messages || [];
    let idx = -1;
    for (let i = 0; i < msgs.length; i++) { if (msgs[i].id === id) { idx = i; break; } }
    if (idx < 0) return;
    let q = '';
    for (let j = idx - 1; j >= 0; j--) { if (msgs[j].role === 'user') { q = String(msgs[j].text || '').trim(); break; } }
    if (!q) { wx.showToast({ title: '找不到原始提问，无法重新问', icon: 'none' }); return; }
    this.setData({ input: q, inputRows: this._rowsOf(q), errorTip: '' });
    wx.showToast({ title: '原问题已放入输入框，可修改后发送', icon: 'none' });
  },

  // v1.6.91：编辑重发 —— 把这条用户消息的原文放回输入框并把这条消息删掉（改写后再发）
  editAndResend(e) {
    if (this.data.thinking) { wx.showToast({ title: '正在思考中，稍后再改', icon: 'none' }); return; }
    const id = e.currentTarget.dataset.id;
    const msgs = this.data.messages || [];
    let idx = -1;
    for (let i = 0; i < msgs.length; i++) { if (msgs[i].id === id) { idx = i; break; } }
    if (idx < 0) return;
    const target = msgs[idx];
    if (target.role !== 'user') return;
    // v1.6.97：不再删除已发送的问题（用户要求「已经发送的问题不要消除」）——
    //   只把原文放回输入框，历史消息保持原样；用户改完再发送，会作为新的一条提问追加在后面
    const patch = { input: String(target.text || ''), errorTip: '' };
    // 把原附件也放回去（如果有）
    if (target.files && target.files.length) {
      patch.pendingFiles = target.files.map(function (f) { return { name: f.name, kind: f.kind || '', fileID: f.fileID || '', thumb: f.thumb || '' }; });
    }
    this.setData(patch);
    wx.showToast({ title: '原问题已放入输入框，改完再发', icon: 'none' });
  },

  // v1.6.91：点击「追问建议」→ 直接发给 AI（与在输入框里打字发送一致）
  askFollow(e) {
    const q = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.q) || '').trim();
    if (!q || this.data.thinking) return;
    // v1.6.97：点「继续」里的建议 → 只把建议放进输入框，不自动发送（用户确认/改完再发）
    this.setData({ input: q, inputRows: this._rowsOf(q), errorTip: '' });
    wx.showToast({ title: '已放入输入框，可修改后发送', icon: 'none' });
  },

  // v1.6.91：停止生成 / 取消等待（等待中点「取消」→ 停止轮询、收起思考态）
  stopGen() {
    try {
      if (this._genSignal) { this._genSignal.cancel = true; if (typeof this._genSignal.stop === 'function') this._genSignal.stop(); }
    } catch (e) {}
    this._genSignal = null;
    const cid = this._genConvId || currentConvId;
    this._genConvId = '';
    if (this._bgThinking) delete this._bgThinking[cid];
    this.setData({ thinking: false, aiThinking: false, liveSteps: [], liveDraft: '', liveThink: '', liveReply: '', livePhase: '', livePhaseText: '', liveBatches: [], liveHints: [], genStopped: true });
    if (cid) { try { persistConv(cid, this._msgsOf(cid), { thinking: false, liveSteps: [], livePhase: '', liveDraft: '' }); } catch (e2) {} }
    try { this._refreshHist(loadConvs().list); } catch (e3) {}
  },

  // 取某会话的消息数组：若它正是当前会话用界面数据（最新），否则从存储读
  _msgsOf(cid) {
    if (currentConvId === cid) return (this.data.messages || []).slice();
    const hit = convOf(cid);
    return (hit && hit.msgs) || [];
  },

  // 结束一个会话的「思考态」：清后台标记；界面还停在它才收起 thinking / 写 errorTip
  _finishConv(cid, ok, errorTip) {
    if (this._bgThinking) delete this._bgThinking[cid];
    if (currentConvId === cid) {
      // v1.6.105：超时/失败收起思考态时，把实时草稿（liveReply / liveSteps / 阶段）也清掉，
      //   否则「正在思考」气泡消失后，对话区里还留着上一次的超时提示/草稿，且没滚回底部 →
      //   回答框不贴着输入框（用户反馈：处理超时后回答框没有保持在输入框上方）
      const patch = { thinking: false, aiThinking: false, liveDraft: '', liveThink: '', liveReply: '', liveSteps: [], liveBatches: [], liveHints: [], livePhase: '', livePhaseText: '', genStopped: false };
      if (!ok) patch.errorTip = errorTip || '生成失败，请重试';
      this.setData(patch);
      // v1.6.129：思考态收起（成功/失败）→ 也走多拍兜底滚底（内容高度刚变化，单拍常常没滚到位）
      this._scrollBottomAfterLanding();
      // v1.6.77：思考结束后，若还有从结果页留下的重新生成需求（之前因正在思考没发）→ 现在补发
      setTimeout(() => { try { this._consumePendingRegen(); } catch (e) {} }, 50);
    }
    // v1.6.73：若正在看的是别的会话，顶部「AI配单」徽标按当前会话的思考态刷新
    else {
      const curBg = !!(this._bgThinking && currentConvId && this._bgThinking[currentConvId]);
      this.setData({ aiThinking: curBg });
    }
    this._refreshHist(loadConvs().list);
  },

  // v1.6.94：流式期间节流滚底（每 120ms 最多一次，避免每条 tick 都触发 scroll-into-view 抖动）
  _scrollBottomThrottled() {
    if (this._scrollThrottle) return;
    this._scrollThrottle = setTimeout(() => {
      this._scrollThrottle = null;
      this._scrollBottom();
    }, 120);
  },
  // v1.6.105：最后一拍滚底（流式结束/回答落地）：等布局稳定（约 60ms）再调一次，只滚一次
  _scrollBottomAfter(ms) {
    if (this._afterTimer) clearTimeout(this._afterTimer);
    this._afterTimer = setTimeout(() => { try { this._scrollBottom(); } catch (e) {} }, ms || 60);
  },
  // v1.6.129：★ 落地后「多拍兜底」滚底 —— 回答落地时一次性渲染了正文 + 清单卡片 + 基础参数行，
  //   单拍 60ms 常常在布局还没稳定前就滚了（内容之后又被撑高 → 回答框下半截被输入框压住）。
  //   这里在落地后 60/180/380/700ms 各补滚一次（都是贴底才生效），并在落地瞬间把 stickBottom 重置为 true
  //   （即使之前用户上滑过、或 onChatScroll 误判成不贴底，落地也要把最新回答推到输入框上方）。
  _scrollBottomAfterLanding() {
    this.setData({ stickBottom: true });
    this._landAt = Date.now();
    try { this._scrollBottom(true); } catch (e) {}
    [60, 180, 380, 700].forEach(function (ms) {
      const t = setTimeout(function () { try { this._scrollBottom(); } catch (e) {} }.bind(this), ms);
      (this._landTimers = this._landTimers || []).push(t);
    }.bind(this));
  },

  // v1.6.107：★ 贴底滚动 —— 流式回答/思考块变高时，scroll-view 不会自己把内容推到输入框上方，
  //   必须每次「内容变了」都再滚一次到底。这里用一个「每次递增」的 scroll-top 驱动（值必须变化才会触发滚动），
  //   并且只在「贴底」状态生效（用户手动往上翻看历史时不强拉）。
  _scrollBottom(force) {
    // v1.6.130：历史视图下完全不介入滚动（之前重设 scrollInto='ai-bottom' 会把历史列表
    //   钉死在底部 → 拉起回弹，且后台回答落地/键盘变化时反复强拉）
    if (this.data.histView) return;
    if (!force && this.data.stickBottom === false) return;
    if (this._sbRaf) return;
    this._sbRaf = true;
    const fire = () => {
      this._sbRaf = false;
      if (this.data.histView) return;
      // 递增一个「极大值」驱动滚到底（每次与上次不同 → 必定触发）
      const wrap = (this._scrollWrap = (this._scrollWrap || 0) + 1);
      const val = 999999 + (wrap % 1000);
      this.setData({ chatScrollTop: val });
    };
    try {
      if (this.triggerRaf) this.triggerRaf(fire); else setTimeout(fire, 16);
    } catch (e) { setTimeout(fire, 16); }
  },

  // v1.6.107：用户手动滚动对话区 —— 离底部超过 80px 就取消「贴底」，回到最底再恢复
  onChatScroll(e) {
    // v1.6.130：历史列表的滚动不参与对话贴底判定（避免污染 stickBottom 后切回对话滚错位置）
    if (this.data.histView) return;
    // 节流：滚动事件很密，这里只在「是否贴底」状态变化时才 setData（程序滚底后也在底部，不会误判）
    if (this._onScrollT) return;
    this._onScrollT = setTimeout(() => { this._onScrollT = null; }, 120);
    try {
      const d = (e && e.detail) || {};
      const sh = Number(d.scrollHeight) || 0, st = Number(d.scrollTop) || 0;
      if (!sh) return;
      // v1.6.129：★ 落地后的「内容撑高」瞬间，scrollHeight 先变大、scrollTop 还没跟上（程序滚底前）→
      //   这一刻算出来的 atBottom 会是 false，把贴底状态误关 → 之后的补滚全被挡 → 回答框被输入框压住。
      //   落地后 900ms 内不因为一次「没到底」就取消贴底（只等程序自己滚回底部）。
      if (this._landAt && (Date.now() - this._landAt) < 900) return;
      const atBottom = (sh - st) <= 160;
      if (this.data.stickBottom !== atBottom) this.setData({ stickBottom: atBottom });
    } catch (err) {}
  },

  // v1.6.107：强制贴底（发送/换会话/点「到底」）
  stickToBottom() {
    this.setData({ stickBottom: true });
    try { this._scrollBottom(true); } catch (e) {}
  },

  // v1.6.107：内容变长了就滚底 —— 用节点尺寸实测（回答框/思考块高度）而不是猜字符数
  _scrollAfterGrow() {
    if (this.data.stickBottom === false) return;
    if (this._growT) clearTimeout(this._growT);
    this._growT = setTimeout(() => {
      this._growT = null;
      try { this._scrollBottom(); } catch (e) {}
      // 流式内容还在长：每 400ms 兜底再滚一次（防止某次 tick 没触发 scrollTop 变化）
      if (this.data.thinking && this.data.stickBottom !== false) {
        if (this._growPoll) clearTimeout(this._growPoll);
        this._growPoll = setTimeout(() => { try { this._scrollAfterGrow(); } catch (e) {} }, 250);
      }
    }, 40);
  },

  // 配单卡片：加入购物车（用结果里已回填的商品数据；价格按身份已算好）
  addToCart(e) {
    const id = e.currentTarget.dataset.id;
    const msg = this.data.messages.find(function (m) { return m.id === id; });
    if (!msg || !msg.items) return;
    const ok = msg.items.filter(function (it) { return it.matched && it.productId; });
    if (!ok.length) { wx.showToast({ title: '清单里没有匹配到的商品，请先编辑清单', icon: 'none' }); return; }
    let added = 0;
    ok.forEach(function (it) {
      const product = {
        id: it.productId, model: it.model, brand: it.brand || '', name: it.name || '',
        categoryId: it.categoryId || '', unit: it.unit || '', summary: it.summary || '',
        retailPrice: it.price ? it.price.retailPrice : null,
        wholesalePrice: it.price ? it.price.wholesalePrice : null,
        dealerPrice: it.price ? it.price.dealerPrice : null,   // v1.6.22：AI 清单最多工程商价，经销商价恒 null
        images: it.image ? [it.image] : []
      };
      try { cart.addToCart(product, it.unit || '', it.qty || 1); added++; } catch (err) { /* 单行失败跳过 */ }
    });
    wx.showToast({ title: added ? ('已加入购物车 ' + added + ' 款') : '加入失败', icon: 'none' });
  },

  // v1.8.126：导出「原表 + 我们的列」—— 读原表/追加列要走 SheetJS（在结果页分包里），
  //   这里把原件与清单带过去，由结果页自动执行 exportReplaced（点文件即得增补后的原表，不用再手点按钮）。
  exportMerged(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = this.data.messages || [];
    let idx = -1;
    for (let i = 0; i < msgs.length; i++) { if (msgs[i] && msgs[i].id === id) { idx = i; break; } }
    const msg = idx >= 0 ? msgs[idx] : null;
    const of = msg && msg.origFile;
    if (!msg || !of || !(of.path || of.fileID)) { wx.showToast({ title: '找不到原表原件，请重新上传原表', icon: 'none' }); return; }
    try { wx.setStorageSync('ai.origFile', JSON.stringify({ name: of.name || '原表.xlsx', kind: 'file', fileID: of.fileID || '', path: of.path || '' })); } catch (eOf) {}
    let rawFiles = [];
    for (let j = idx - 1; j >= 0; j--) { if (msgs[j] && msgs[j].role === 'user') { rawFiles = msgs[j].files || []; break; } }
    if (!origTableOf(rawFiles)) rawFiles = rawFiles.concat([{ name: of.name || '原表.xlsx', kind: 'xlsx', fileID: of.fileID || '', path: of.path || '' }]);
    const ctx = this._ctxOf(msg.id);
    wx.setStorageSync('ai.editItems', JSON.stringify({ items: msg.items, reply: msg.text || '', files: rawFiles, origText: ctx.origText, lastReply: ctx.lastReply, history: ctx.history, conversationId: currentConvId || '', convMsgId: msg.id, taskId: msg.taskId || '', steps: msg.steps || [], separateAsk: false, autoReplaced: true }));
    wx.navigateTo({ url: '/pages/ai/result' });
  },

  // 编辑清单：带着这份清单去结果页（编辑后可直接加入购物车）
  editResult(e) {
    const id = e.currentTarget.dataset.id;
    const msg = this.data.messages.find(function (m) { return m.id === id; });
    if (!msg || !msg.items) return;
    // v1.6.22：带出用户消息里的原附件（工程造价表原地替换要用）
    // v1.8.126：原附件挂在「这条回答之前最近的用户消息」上（原代码按回答 id 找，找到的是回答本身 → files 恒空，
    //   结果页读不到原表 → 只能另出一张新表）
    let rawMsg = null;
    for (let i = 0; i < this.data.messages.length; i++) {
      if (this.data.messages[i].id === id) {
        for (let j = i - 1; j >= 0; j--) { if (this.data.messages[j].role === 'user') { rawMsg = this.data.messages[j]; break; } }
        break;
      }
    }
    if (msg.origFile && !(rawMsg && origTableOf(rawMsg.files))) {
      rawMsg = rawMsg || { files: [] };
      rawMsg = Object.assign({}, rawMsg, { files: (rawMsg.files || []).concat([{ name: msg.origFile.name || '原表.xlsx', kind: 'xlsx', fileID: msg.origFile.fileID || '', path: msg.origFile.path || '' }]) });
    }
    // v1.6.74：带上这条回答对应的原问题 + 上次回答，结果页「重新生成」有上下文
    const ctx = this._ctxOf(msg.id);
    // v1.8.110：记下用户是否明确要求「另出一张」——默认在原表基础上追加我们的列，仅当有该意图时才给「另出一张」入口
    const _separateAsk = /(另出一张|另外出一张|另出一份|另外出一份|单独出一张|单独出一份|单独成表|另起一张|新出一张|新做一张|拆开|只列我们|只要我们的|不要原表|重新生成一张)/.test(String(ctx.origText || ''));
    // v1.8.111：把本次原件（含本地路径 path / fileID）单独记一份，结果页读原表时兜底（fileID 过期也不怕）
    try {
      const _of = origTableOf((rawMsg && rawMsg.files) || []) || (msg.origFile && (msg.origFile.path || msg.origFile.fileID) ? msg.origFile : null);
      if (_of) wx.setStorageSync('ai.origFile', JSON.stringify({ name: _of.name || '', kind: _of.kind || 'file', fileID: _of.fileID || '', path: _of.path || '' }));
    } catch (eOf) {}
    wx.setStorageSync('ai.editItems', JSON.stringify({ items: msg.items, reply: msg.text || '', files: (rawMsg && rawMsg.files) || [], origText: ctx.origText, lastReply: ctx.lastReply, history: ctx.history, conversationId: currentConvId || '', convMsgId: msg.id, taskId: msg.taskId || '', steps: msg.steps || [], separateAsk: msg.origFile ? false : _separateAsk, autoReplaced: false }));
    wx.navigateTo({ url: '/pages/ai/result' });
  },

  // v1.6.133：参数列点击 → 底部弹层查看完整参数（表格里只显示 2 行，长参数不丢）
  openParamDetail(e) {
    const d = e.currentTarget.dataset || {};
    const msg = (this.data.messages || []).find(function (m) { return String(m.id) === String(d.id); });
    const it = msg && msg.items && msg.items[Number(d.idx)];
    if (!it) return;
    this.setData({
      paramDetail: {
        show: true,
        model: it.model || '',
        brand: it.brand || '',
        category: itemCategoryText(it),
        text: it.paramsText || itemParamText(it) || it.summary || '暂无参数'
      }
    });
  },
  closeParamDetail() { this.setData({ 'paramDetail.show': false }); },

  // ── v1.6.39：产物入口（每条回答下方：清单 / 原表替换 / 复制回复 / 复制清单）──
  _origOf(id) {
    const msgs = this.data.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].id === id) { for (let j = i - 1; j >= 0; j--) { if (msgs[j].role === 'user' && msgs[j].text) return msgs[j].text; } } }
    return wx.getStorageSync('ai.lastQuestion') || '';
  },
  // v1.6.74：取「这条回答」的上下文（原问题 + 上次回答 + 历史会话），给结果页重新生成用
  _ctxOf(id) {
    const msgs = this.data.messages || [];
    let idx = -1;
    for (let i = 0; i < msgs.length; i++) { if (msgs[i].id === id) { idx = i; break; } }
    if (idx < 0) return { origText: wx.getStorageSync('ai.lastQuestion') || '', lastReply: '', history: [] };
    let orig = '';
    for (let j = idx - 1; j >= 0; j--) { if (msgs[j].role === 'user' && msgs[j].text) { orig = msgs[j].text; break; } }
    const hist = msgs.slice(Math.max(0, idx - 6), idx).filter(function (m) { return m.role === 'user' || m.role === 'assistant'; })
      .map(function (m) { return { role: m.role, content: m.text || '' }; });
    return { origText: orig, lastReply: msgs[idx] && msgs[idx].text || '', history: hist };
  },
  // 展开/收起本条回答的「处理过程」（固定流程步骤，默认折叠）
  toggleSteps(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { showSteps: !m.showSteps }) : m; });
    this.setData({ messages: msgs });
  },
  // v1.6.151：展开/收起「思考过程」（模型原文，默认展开）
  toggleThink(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { showThink: m.showThink === false }) : m; });
    this.setData({ messages: msgs });
  },
  // v1.6.151：实时生成中，展开/收起固定流程步骤
  toggleLiveSteps() {
    this.setData({ liveStepsOpen: !this.data.liveStepsOpen });
  },
  // v1.6.157：配单思路 / 备选型号 默认折叠，点标题行展开/收起
  toggleStrategy(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { showStrategy: !m.showStrategy }) : m; });
    this.setData({ messages: msgs });
  },
  toggleAlts(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { showAlts: !m.showAlts }) : m; });
    this.setData({ messages: msgs });
  },
  // v1.6.153：已完成回答里点某批流水 → 展开/收起该批
  toggleItemBatch(e) {
    const id = e.currentTarget.dataset.id;
    const bi = Number(e.currentTarget.dataset.bi);
    const msgs = (this.data.messages || []).map(function (m) {
      if (m.id !== id) return m;
      const arr = (m.batches || []).map(function (b, i) { return i === bi ? Object.assign({}, b, { open: !b.open }) : b; });
      return Object.assign({}, m, { batches: arr });
    });
    this.setData({ messages: msgs });
  },
  // v1.6.153：点某批思考流水 → 展开/收起该批（其余不动，用户手动控制后不影响自动逻辑）
  toggleBatch(e) {
    const bi = Number(e.currentTarget.dataset.bi);
    const cur = (this.data.liveBatches || [])[bi];
    if (!cur) return;
    const nextOpen = !cur.open;
    const arr = (this.data.liveBatches || []).map(function (b, i) { return i === bi ? Object.assign({}, b, { open: nextOpen }) : b; });
    this.setData({ liveBatches: arr });
    const bgMap = this._bgThinking || {};
    Object.keys(bgMap).forEach(function (cid) {
      const bg = bgMap[cid];
      if (!bg) return;
      // v1.6.155：记住用户对这批的手动操作（true=手动展开，false=手动收起）→ 后续自动逻辑不再覆盖
      if (bg.batches) bg.batches = arr;
      if (!bg.manualOpen) bg.manualOpen = {};
      bg.manualOpen[cur.id] = nextOpen;
    });
  },
  // v1.6.152：待确认的写操作 → 用户点「确认继续」：带 confirmNames 把本轮请求重发（云端放行这些工具）
  confirmRun() {
    const cs = (this.data.liveConfirms || []).map(function (x) { return x.name; }).filter(Boolean);
    if (!cs.length) return;
    // 找本轮用户问题（最后一条 user 消息）
    const msgs = this.data.messages || [];
    let q = '';
    let uIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i] && msgs[i].role === 'user' && msgs[i].text) { q = msgs[i].text; uIdx = i; break; } }
    if (!q) { try { q = wx.getStorageSync('ai.lastQuestion') || ''; } catch (eQ) {} }
    if (!q) { wx.showToast({ title: '找不到本轮问题，请重新发送', icon: 'none' }); return; }
    try { if (this.data.thinking && this._genSignal && this._genSignal.stop) { this._genSignal.stop(); } } catch (eS) {}
    this._pendingConfirmNames = cs;
    // 去掉刚才挂着的这条 user 消息（send() 会重新追加，避免重复两条一样的提问）
    if (uIdx >= 0) {
      const trimmed = msgs.slice(0, uIdx);
      this.setData({ messages: attachRich(trimmed) });
    }
    this.setData({ thinking: false, aiThinking: false, liveConfirms: [], input: q });
    wx.nextTick(() => { try { this.send(); } catch (eC) { console.log('[confirmRun] send err', eC && eC.message); } });
  },
  // 按 taskId 取任务（复制产物时确保拿的是最新结果）
  async _copyTaskItems(id) {
    const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
    return (msg && msg.items) || [];
  },
// 产物：复制回复文本
  copyReply(e) {
    const id = e.currentTarget.dataset.id;
    const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
    const txt = (msg && msg.text) || '';
    if (!txt) { wx.showToast({ title: '没有可复制的文本', icon: 'none' }); return; }
    wx.setClipboardData({ data: txt, success: function () { wx.showToast({ title: '已复制回复', icon: 'none' }); } });
  },
  // 产物：复制配单清单（TSV，可直接粘贴到表格）
  async copyItems(e) {
    const id = e.currentTarget.dataset.id;
    const items = await this._copyTaskItems(id);
    if (!items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    // v1.6.86：复制清单同导出表格口径 —— 加「参数」列（基础参数），价格叫「单价」
    // v1.6.133：与表格 / 编辑清单 / 导出 Excel 同列顺序（品牌/类别/型号/参数/数量/单价/小计，其余列随后）
    const lines = ['品牌\t类别\t型号\t参数\t数量\t单价\t小计\t名称\t单位'];
    items.forEach(function (it) {
      const up = it.price && it.price.unitPrice ? it.price.unitPrice : '';
      const sub = up ? (Number(up) * (Number(it.qty) || 0)) : '';
      lines.push([it.brand || '', itemCategoryText(it), it.model || '', itemParamText(it), it.qty || 0, up, sub, it.name || '', it.unit || ''].join('\t'));
    });
    wx.setClipboardData({ data: lines.join('\n'), success: function () { wx.showToast({ title: '已复制清单（可粘贴到表格）', icon: 'none' }); } });
  },
  // 产物：导出/生成清单表格 —— v1.6.156：★ 像 WorkBuddy 那样给一张「完整的配单表」：
  //   · 列顺序：品牌 / 类别 / 型号 / 参数 / 数量 / 单价 / 小计 / 备注
  //     （参数 = 小程序商品库里的完整参数，不是模型摘要；备注 = 模型给的本行口径/安装位置/供电说明，没有就用选择理由）
  //   · 表尾附「配单思路」（strategy）与「备选型号」（alternatives）两个区块（同一张表里，空一行分隔）
  //   · 生成后直接打开文件；同时在消息上留一个「已生成：xxx.xlsx」可再点
  async exportItems(e) {
    const id = e.currentTarget.dataset.id;
    const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
    if (msg && msg.origFile) return this.exportMerged(e);
    const items = (msg && msg.items) || [];
    if (!items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    try {
      const ex = this._buildXlsxForMsg(msg);
      if (!ex) { wx.showToast({ title: '导出引擎不可用，请升级后重试', icon: 'none' }); return; }
      try {
        const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { exported: ex }) : m; });
        this.setData({ messages: msgs });
        persistMessages(msgs);
      } catch (eS) {}
      wx.openDocument({ filePath: ex.path, fileType: 'xlsx', showMenu: true, fail: () => wx.showToast({ title: '已生成，请在聊天文件中打开', icon: 'none' }) });
    } catch (err) { wx.showToast({ title: '导出失败：' + ((err && err.message) || '未知原因').slice(0, 20), icon: 'none' }); }
  },
  // ══════ v1.6.92：产物导出多样化（文档 / PDF / 演示）══════
  // 云函数没有 libreoffice / puppeteer，这里全部在小程序端用「最小合法文件格式」生成：
  //   · .docx = OOXML 压缩包（小程序端无 zlib → 自己写 store 无压缩 zip）
  //   · .pdf  = 手写极简 PDF（用 canvas 把中文画成位图嵌进 PDF，避免字体问题）
  //   · .pptx = OOXML 压缩包（封面 + 清单页）

  // UTF-8 编码：优先 TextEncoder；老基础库没有就手写（中文文件名/内容必须）
  _utf8(str) {
    const s = String(str == null ? '' : str);
    try { if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s); } catch (e) {}
    try { if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'utf8')); } catch (e2) {}
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
        const c2 = s.charCodeAt(++i);
        const cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
        out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return new Uint8Array(out);
  },
  // 极简 ZIP 打包（store 无压缩）—— 生成 docx / pptx 用
  _zipStore(files) {
    const crcTable = (function () {
      // 注意：不能存 Uint8Array（>127 的值会被截成 8 位，导致 CRC 错）；用普通数字数组
      const t = new Array(256);
      for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; }
      return t;
    })();
    const crc32 = function (u8) {
      let c = 0xFFFFFFFF;
      for (let i = 0; i < u8.length; i++) c = (c >>> 8) ^ crcTable[(c ^ u8[i]) & 0xFF];
      return (c ^ 0xFFFFFFFF) >>> 0;
    };
    const chunks = [];
    const central = [];
    let offset = 0;
    const u32 = function (n) { return new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]); };
    const u16 = function (n) { return new Uint8Array([n & 255, (n >>> 8) & 255]); };
    const utf8 = this._utf8.bind(this);
    files.forEach(function (f) {
      const nameB = utf8(f.name);
      const crc = crc32(f.data);
      const local = new Uint8Array([].concat(Array.from(u32(0x04034b50)), Array.from(u16(20)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u32(crc)), Array.from(u32(f.data.length)), Array.from(u32(f.data.length)), Array.from(u16(nameB.length)), Array.from(u16(0))));
      chunks.push(local); chunks.push(nameB); chunks.push(f.data);
      const cen = new Uint8Array([].concat(Array.from(u32(0x02014b50)), Array.from(u16(20)), Array.from(u16(20)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u32(crc)), Array.from(u32(f.data.length)), Array.from(u32(f.data.length)), Array.from(u16(nameB.length)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u32(0)), Array.from(u32(offset))));
      central.push(cen); central.push(nameB);
      offset += local.length + nameB.length + f.data.length;
    });
    let cenSize = 0; central.forEach(function (c) { cenSize += c.length; });
    const eocd = new Uint8Array([].concat(Array.from(u32(0x06054b50)), Array.from(u16(0)), Array.from(u16(0)), Array.from(u16(files.length)), Array.from(u16(files.length)), Array.from(u32(cenSize)), Array.from(u32(offset)), Array.from(u16(0))));
    let total = 0; chunks.forEach(function (c) { total += c.length; }); central.forEach(function (c) { total += c.length; }); total += eocd.length;
    const out = new Uint8Array(total);
    let pos = 0;
    const put = function (u8) { out.set(u8, pos); pos += u8.length; };
    chunks.forEach(put); central.forEach(put); put(eocd);
    return out;
  },
  _xmlEsc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); },
  _itemsOf(id) {
    const msg = (this.data.messages || []).find(function (m) { return m.id === id; });
    return { msg: msg || null, items: (msg && msg.items) || [] };
  },

  // ① 导出 Word 文档（.docx，OOXML + store zip）
  async exportDocx(e) {
    const id = e.currentTarget.dataset.id;
    const d = this._itemsOf(id);
    if (!d.items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    try {
      let body = '<w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>配单方案</w:t></w:r></w:p>';
      if (d.msg && d.msg.text) body += '<w:p><w:r><w:t xml:space="preserve">' + this._xmlEsc(d.msg.text).slice(0, 3000) + '</w:t></w:r></w:p>';
      body += '<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>';
      // v1.6.135：Word 导出也对齐统一列顺序（品牌/类别/型号/参数/数量/单价/小计，名称/单位附后）
      const head = ['品牌', '类别', '型号', '参数', '数量', '单价', '小计', '名称', '单位'];
      body += '<w:tr>' + head.map(function (h) { return '<w:tc><w:p><w:r><w:t>' + h + '</w:t></w:r></w:p></w:tc>'; }).join('') + '</w:tr>';
      d.items.forEach(function (it) {
        const up = it.price && it.price.unitPrice != null ? it.price.unitPrice : '';
        const qty = it.qty || 1;
        const row = [it.brand || '', itemCategoryText(it), it.model || '', itemParamText(it), String(qty), up === '' ? '' : '¥' + up, up === '' ? '' : '¥' + (Math.round(up * qty * 100) / 100), it.name || '', it.unit || ''];
        body += '<w:tr>' + row.map(function (c) { return '<w:tc><w:p><w:r><w:t>' + String(c).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</w:t></w:r></w:p></w:tc>'; }).join('') + '</w:tr>';
      });
      body += '</w:tbl>';
      const doc = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + '</w:body></w:document>';
      const ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
      const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
      const zip = this._zipStore([{ name: '[Content_Types].xml', data: this._utf8(ct) }, { name: '_rels/.rels', data: this._utf8(rels) }, { name: 'word/document.xml', data: this._utf8(doc) }]);
      const path = wx.env.USER_DATA_PATH + '/配单方案_' + Date.now() + '.docx';
      wx.getFileSystemManager().writeFileSync(path, zip.buffer);
      wx.openDocument({ filePath: path, fileType: 'docx', showMenu: true, fail: function () { wx.showToast({ title: '已生成 Word 文档', icon: 'none' }); } });
    } catch (err) { wx.showToast({ title: '导出失败：' + ((err && err.message) || ''), icon: 'none' }); }
  },

  // ② 导出 PDF（canvas 画中文位图 → 极简 PDF 内嵌 JPEG）
  async exportPdf(e) {
    const id = e.currentTarget.dataset.id;
    const d = this._itemsOf(id);
    if (!d.items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    try {
      const lines = ['配单方案'];
      if (d.msg && d.msg.text) lines.push(String(d.msg.text).slice(0, 80));
      lines.push('');
      d.items.forEach(function (it, i) {
        const up = it.price && it.price.unitPrice != null ? it.price.unitPrice : '';
        lines.push((i + 1) + '. ' + (it.model || '') + '  x' + (it.qty || 1) + (it.name ? '  ' + it.name : '') + (up !== '' ? '  ¥' + up : ''));
      });
      const W = 1240, H = 1754;
      const canvas = wx.createOffscreenCanvas({ type: '2d', width: W, height: H });
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#18191C';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText(lines[0], 80, 100);
      ctx.font = '26px sans-serif';
      let y = 160;
      for (let i = 1; i < lines.length && y < H - 80; i++) {
        const t = String(lines[i]);
        if (t.length > 40) { ctx.fillText(t.slice(0, 40), 80, y); y += 40; ctx.fillText(t.slice(40, 80), 80, y); }
        else ctx.fillText(t, 80, y);
        y += 44;
      }
      const img = canvas.toDataURL('image/jpeg', 0.85);
      const b64 = img.split(',')[1] || '';
      const imgBytes = new Uint8Array(wx.base64ToArrayBuffer(b64));
      const pdf = this._buildPdf(W, H, imgBytes);
      const path = wx.env.USER_DATA_PATH + '/配单方案_' + Date.now() + '.pdf';
      wx.getFileSystemManager().writeFileSync(path, pdf.buffer);
      wx.openDocument({ filePath: path, fileType: 'pdf', showMenu: true, fail: function () { wx.showToast({ title: '已生成 PDF', icon: 'none' }); } });
    } catch (err) { wx.showToast({ title: 'PDF 导出失败：' + ((err && err.message) || ''), icon: 'none' }); }
  },
  _buildPdf(w, h, jpegBytes) {
    const that = this;
    const parts = [];
    const offsets = [0];
    let len = 0;
    const push = function (u8) { parts.push(u8); len += u8.length; };
    const pushStr = function (str) { push(that._utf8(str)); };
    const obj = function (num, body) { offsets[num] = len; pushStr(num + ' 0 obj\n' + body + '\nendobj\n'); };
    pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h + '] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>');
    offsets[4] = len;
    pushStr('4 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + Math.round(w / 2) + ' /Height ' + Math.round(h / 2) + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpegBytes.length + ' >>\nstream\n');
    push(jpegBytes);
    pushStr('\nendstream\nendobj\n');
    const content = 'q ' + w + ' 0 0 ' + h + ' 0 0 cm /Im0 Do Q';
    obj(5, '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
    const xref = len;
    let x = 'xref\n0 6\n0000000000 65535 f \n';
    for (let i = 1; i <= 5; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    x += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    pushStr(x);
    let total = 0; parts.forEach(function (p) { total += p.length; });
    const out = new Uint8Array(total); let pos = 0; parts.forEach(function (p) { out.set(p, pos); pos += p.length; });
    return out;
  },

  // ③ 导出演示文稿（.pptx：封面 + 清单页，store zip）
  async exportPpt(e) {
    const id = e.currentTarget.dataset.id;
    const d = this._itemsOf(id);
    if (!d.items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    try {
      const slide1 = '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="2381250"/><a:ext cx="10000000" cy="1500000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="4000"/><a:t>配单方案</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
      const listXml = d.items.map(function (it, i) { return '<a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>' + (i + 1) + '. ' + String(it.model || '') + ' × ' + (it.qty || 1) + (it.name ? '  ' + String(it.name).slice(0, 16) : '') + '</a:t></a:r></a:p>'; }).join('');
      const slide2 = '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="400000"/><a:ext cx="10000000" cy="800000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="2800"/><a:t>配单清单</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="1400000"/><a:ext cx="10000000" cy="5000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>' + listXml + '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
      const ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>';
      const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>';
      const pres = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>';
      const presRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>';
      const zip = this._zipStore([
        { name: '[Content_Types].xml', data: this._utf8(ct) },
        { name: '_rels/.rels', data: this._utf8(rels) },
        { name: 'ppt/presentation.xml', data: this._utf8(pres) },
        { name: 'ppt/_rels/presentation.xml.rels', data: this._utf8(presRels) },
        { name: 'ppt/slides/slide1.xml', data: this._utf8(slide1) },
        { name: 'ppt/slides/slide2.xml', data: this._utf8(slide2) }
      ]);
      const path = wx.env.USER_DATA_PATH + '/配单方案_' + Date.now() + '.pptx';
      wx.getFileSystemManager().writeFileSync(path, zip.buffer);
      wx.openDocument({ filePath: path, fileType: 'pptx', showMenu: true, fail: function () { wx.showToast({ title: '已生成演示文稿', icon: 'none' }); } });
    } catch (err) { wx.showToast({ title: 'PPT 导出失败：' + ((err && err.message) || ''), icon: 'none' }); }
  },

  // v1.6.40：展开/收起「全部产物」入口行
  toggleArtifacts(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { showArtifacts: !m.showArtifacts }) : m; });
    this.setData({ messages: msgs });
  },
  // 产物：展开/收起更多操作
  toggleMore(e) {
    const id = e.currentTarget.dataset.id;
    const msgs = (this.data.messages || []).map(function (m) { return m.id === id ? Object.assign({}, m, { showMore: !m.showMore }) : m; });
    this.setData({ messages: msgs });
  }
});

// v1.6.39：配单产物入口（回答下方工具栏）不需要额外组件；导出复用管理端 SheetJS（相对路径从 components/tab-ai 出发）

// v1.6.89：云端 phase 原始值 → 中文阶段名（「正在思考」右边不再显示 kb / stock 这种内部代号）
const PHASE_TEXT = {
  parse: '理解需求', config: '检查模型配置', kb: '检索知识库', stock: '读取库存',
  match: '分析可匹配商品', think: '分析需求', price: '匹配商品库', error: '生成失败',
  step: '处理中', 'think-live': '模型思考', tool: '调用工具'
};
// v1.6.152：实时回答草稿的乱码清洗 —— 流式过程中模型可能先吐 ` ```json {"reply":"…` 这种半截 JSON，
//   直接显示就是「乱码」；这里把围栏/JSON 残片剥掉（与后端 stripCodeNoise 同口径，前端单独一份避免跨端引用）。
function cleanLiveReply(text) {
  let s = String(text || '');
  if (!s) return '';
  s = s.replace(/```(?:json|JSON|javascript|js)?\s*[\s\S]*?```/g, ' ');
  s = s.replace(/```[\s\S]*$/g, ' ');
  s = s.replace(/\{\s*"(?:reply|items|followUps|blocks)"\s*:[\s\S]*$/g, ' ');
  s = s.replace(/(?:^|\n)[ \t]*[\{\}\[\]":,]+[ \t]*(?=\n|$)/g, '\n');
  s = s.replace(/(?:^|\n)[ \t]*"[a-zA-Z_]+"[ \t]*:[ \t]*[^\n]{0,200}$/gm, '\n');
  return s.replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
}


function phaseTextOf(phase) {
  const p = String(phase || '').trim();
  if (!p) return '';
  if (PHASE_TEXT[p]) return PHASE_TEXT[p];
  // 兼容中文 / 其它 unknown：原样显示（此时它是中文，不会有 kb 这种）
  return p.slice(0, 12);
}
// v1.8.41：顶部阶段文案带实时进度 —— 检索知识库时显示「检索知识库（已读 N 条）」，
//   不让用户只看到静止的「检索知识库」或一句「正在分析你的需求」以为卡住。
function phaseLabelOf(bg) {
  const phase = bg && bg.phase;
  const base = phaseTextOf(phase);
  if (bg && bg.kbRead > 0 && (phase === 'kb' || bg.hbPhase === '检索知识库')) {
    return '检索知识库 · 已读 ' + bg.kbRead + ' 条';
  }
  return base;
}

Component(tabComponent.makeTabComponent(__compCfg));

// v1.6.86：清单项「参数」列文本（与结果页/导出表格同一口径）
function itemParamText(it) {
  if (!it) return '';
  // v1.8.18：⭐ 清单「参数」列改用后端下发的完整 params（不再只取 summary 前 120 字；用户反馈参数总被统一截断）
  const p = it.params;
  if (typeof p === 'string' && p.trim()) return p.trim();
  if (Array.isArray(p) && p.length) {
    return p.map(function (x) {
      if (!x) return '';
      if (typeof x === 'string') return x.trim();
      const l = String(x.label || x.name || '').trim();
      const v = String(x.value || '').trim();
      if (l && v) return l + ':' + v;
      return l || v;
    }).filter(Boolean).join('；');
  }
  return String(it.summary || '').trim();
}
