// pages/ai/result.js —— 配单结果 · 编辑清单（v1.6.0）
// 数据来源：ai.editItems（{items, reply}）—— 由对话页「编辑清单」写入
// 操作：改数量 / 删行 / 重新生成（带修改意见）/ 加入购物车 / 直接开单
const { themed } = require('../../utils/theme');
const ai = require('../../services/ai');
const cart = require('../../utils/cart');
const tabHost = require('../../utils/tab-host');
const { categoryName } = require('../../utils/search');
// v1.6.22：导出清单表格 / 工程造价表原地改写（复用管理端同一份 SheetJS）
// v1.6.74：读 xlsx 仍用 SheetJS；**写清单**改用 quote/vendor/xlsx-lite（轻量、主包内），
//   并把首次加载失败的原因记下来（旧版一律笼统提示，排查不到是哪层的锅）。
let XLSX = null;
let XLSX_ERR = '';
// v1.6.99：SheetJS（admin 分包 880KB）改为「用时再加载」—— 只有「原表替换」读取用户上传的 xlsx 才需要；
//   导出清单只走主包内 xlsx-lite，不再在页面加载时加载 SheetJS（避免分包未加载时一进页就报引擎错误）。
function loadXLSX() {
  if (XLSX) return XLSX;
  // v1.8.127：★ 不能跨分包 require（pages/ai → pages/admin 运行时报 module is not defined）——
  //   在 pages/ai 自己分包内放一份 xlsx.full.min.js，随 pages/ai 分包一起加载。
  try { XLSX = require('./vendor/xlsx.full.min.js'); XLSX_ERR = ''; } catch (e) { XLSX = null; XLSX_ERR = (e && e.message) || String(e); }
  return XLSX;
}
let XL = null;
try { XL = require('../../utils/xlsx-lite.js'); } catch (e) { XL = null; }
try { if (XLSX_ERR) console.warn('[ai/result] SheetJS 未加载：', XLSX_ERR); } catch (e) {}
try { if (!XL) console.warn('[ai/result] xlsx-lite 未加载'); } catch (e) {}

// v1.6.86：清单项里的「参数」列文本 ——
//   优先用云端拍好的 params 文本；老数据（没带 params）时用 summary 兜底。
function paramTextOfItem(it) {
  if (!it) return '';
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

// v1.6.133 / v1.6.135：清单项「类别」文本 —— 与对话页同口径（优先云端中文 categoryName，
//   其次过本地缓存映射；兼容历史会话直接落了 cat_xxx 的情况）
function itemCategoryText(it) {
  if (!it) return '';
  const raw = String(it.categoryName || it.category || it.categoryId || '').trim();
  if (!raw) return '';
  const mapped = categoryName(raw);
  return mapped || (/^cat_/.test(raw) ? '' : raw);
}

// 轻量版导出清单（xlsx-lite 产 base64 xlsx）：
//   v1.6.133：前 7 列与回答清单 / 编辑清单完全一致 —— 品牌 / 类别 / 型号 / 参数 / 数量 / 单价 / 小计，
//   名称 / 单位 / 选择理由 / 匹配状态附后。
function buildListXlsx(items) {
  if (!XL) return '';
  const head = ['品牌', '类别', '型号', '参数', '数量', '单价', '小计', '名称', '单位', '选择理由', '匹配状态'];
  const rows = [head.map(function (h) { return { v: h, s: 'head' }; })];
  (items || []).forEach(function (it) {
    const up = it.price ? (it.price.wholesalePrice != null ? it.price.wholesalePrice : it.price.unitPrice) : null;
    const qty = Number(it.qty) || 0;
    rows.push([
      { v: it.brand || '' }, { v: itemCategoryText(it) }, { v: it.model || '' }, { v: paramTextOfItem(it) },
      { v: qty },
      { v: up != null ? up : '' }, { v: up != null ? Math.round(up * qty * 100) / 100 : '' },
      { v: it.name || '' }, { v: it.unit || '' },
      { v: it.reason || '' }, { v: it.matched ? '已匹配' : '未匹配（需人工确认）' }
    ]);
  });
  return XL.build({
    sheetName: '配单清单',
    cols: [{ wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 40 }, { wch: 8 }, { wch: 12 }, { wch: 12 }, { wch: 26 }, { wch: 8 }, { wch: 30 }, { wch: 14 }],
    heights: { 0: 26 },
    rows: rows
  });
}

// 当前清单 → 购物车的操作凭据（v1.6.74）：重新生成后要「顶掉」上一份清单加的购物车条目，
// 否则旧型号还在、导致加购/开单混进旧型号。这里只按「本页清单」加/删，不碰用户手动加的其他东西。
function listKeyOf(it) { return (it && it.productId ? it.productId : ('m:' + (it && it.model ? it.model : ''))) + '_' + (it && it.unit ? it.unit : ''); }

function calc(items) {
  let qty = 0, total = 0;
  (items || []).forEach(function (it) {
    const q = Number(it.qty) || 0;
    qty += q;
    const p = it.price && Number(it.price.unitPrice);
    if (isFinite(p)) total += p * q;
  });
  return { totalQty: qty, totalPrice: total.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',') };
}

Page(themed({
  data: {
    items: [],
    reply: '',
    origText: '',        // 原始需求（第一轮用户输入）
    feedback: '',
    regenOpen: false,
    regenerating: false,
    checkedCount: 0,
    totalQty: 0,
    totalPrice: '0',
    files: [],            // v1.6.22：本轮用户原附件（造价表原地替换用）
    hasOrig: false,      // v1.8.111：是否有上传的原表原件（files 或 ai.origFile 任一有）——决定是否显示「原表增补我们的列」按钮
    separateAsk: false,  // v1.8.110：用户是否明确要求「另出一张」（默认 false → 原表基础上追加我们的列）
    exporting: false,
    // v1.6.74：本条回答的上下文（重新生成要带着它，否则模型没有记忆）
    lastReply: '',
    history: [],
    conversationId: '',
    convMsgId: 0,
    taskId: '',        // v1.8.48：反馈归因关联的任务 ID
    // v1.6.74：本次清单加到购物车的记录（重新生成后用于把旧的替换掉）
    cartKeys: [],
    kbUsed: 0,
    embUsed: false,
    // v1.6.133：参数列点开看完整参数
    paramDetail: { show: false, model: '', category: '', brand: '', text: '' }
  },

  onLoad() {
    let items = [], reply = '', autoReplaced = false;
    try {
      const raw = wx.getStorageSync('ai.editItems');
      const d = typeof raw === 'string' ? JSON.parse(raw) : raw;
      items = (d && d.items) || [];
      reply = (d && d.reply) || '';
      autoReplaced = !!(d && d.autoReplaced);
      this.setData({ origText: (d && d.origText) || '', files: (d && d.files) || [], lastReply: (d && d.lastReply) || '', history: (d && d.history) || [], conversationId: (d && d.conversationId) || '', convMsgId: (d && d.convMsgId) || 0, taskId: (d && d.taskId) || '', separateAsk: !!(d && d.separateAsk), hasOrig: this._origMeta((d && d.files) || []) ? true : false });
    } catch (e) {}
    // v1.8.126：从对话页点「原表_已增补我们的型号.xlsx」进来的 —— 直接自动导出原表增补，不用再手点按钮
    if (autoReplaced) {
      const that = this;
      setTimeout(function () { try { that.exportReplaced(); } catch (eAR) {} }, 400);
    }
    this._setItems(items);
    this.setData({ reply: reply });
    // 原始需求：取对话页保存的第一条用户消息
    try {
      const q = wx.getStorageSync('ai.lastQuestion');
      if (q && !this.data.origText) this.setData({ origText: q });
    } catch (e) {}
  },

  _setItems(items) {
    // v1.6.133：统一补「类别」和拍平「参数」文本（表格列 + 详情弹层 + 导出共用）
    const arr = (items || []).map(function (it) {
      const cat = itemCategoryText(it);
      const ps = paramTextOfItem(it);
      if (it.category === cat && it.paramsText === ps) return it;
      return Object.assign({}, it, { category: cat, paramsText: ps });
    });
    const c = calc(arr);
    this.setData({ items: arr, checkedCount: arr.filter(function (it) { return it.matched; }).length, totalQty: c.totalQty, totalPrice: c.totalPrice });
  },

  goBack() { wx.navigateBack({ delta: 1 }); },
  noop() {},

  // v1.6.133：参数列点击 → 弹层看完整参数
  openParamDetail(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const it = (this.data.items || [])[idx];
    if (!it) return;
    this.setData({
      paramDetail: {
        show: true,
        model: it.model || '',
        brand: it.brand || '',
        category: itemCategoryText(it),
        text: it.paramsText || paramTextOfItem(it) || '暂无参数'
      }
    });
  },
  closeParamDetail() { this.setData({ 'paramDetail.show': false }); },

  changeQty(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const d = Number(e.currentTarget.dataset.d);
    const arr = this.data.items.slice();
    if (!arr[idx]) return;
    const n = (Number(arr[idx].qty) || 1) + d;
    if (n < 1) return;
    arr[idx] = Object.assign({}, arr[idx], { qty: n });
    this._setItems(arr);
    this._syncCartIfAdded();   // v1.6.74：已加购的清单改了数量，购物车同步
  },

  removeItem(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const arr = this.data.items.slice();
    arr.splice(idx, 1);
    this._setItems(arr);
    this._syncCartIfAdded();   // v1.6.74：已加购的清单删了行，购物车同步
  },

  // ── 重新生成 ──────────────────────────────────────────────
  openRegen() { this.setData({ regenOpen: true, feedback: '' }); },
  closeRegen() { this.setData({ regenOpen: false }); },
  onFeedback(e) { this.setData({ feedback: e.detail.value }); },
  quickFeedback(e) {
    const q = e.currentTarget.dataset.q || '';
    const cur = this.data.feedback || '';
    const next = cur ? (cur + '；' + q) : q;
    this.setData({ feedback: next });
  },

  // v1.6.77：重新生成改为「回到 AI 配单对话框 → 把新需求发给对话框 → 走一遍正常任务」。
  //   不再在本页偷偷起一个 regen 任务（那样对话里看不到这次追问、旧清单也容易被合并回来、还得手动刷新）。
  //   这里只做两件事：① 把修改需求写进 ai.pendingRegen（对话页 onShow 取走）；② 回宿主页 AI 栏。
  doRegen() {
    if (this.data.regenerating) return;
    const feedback = (this.data.feedback || '').trim();
    this.setData({ regenOpen: false });
    const lastItems = (this.data.items || []).map(function (it) { return { model: it.model, qty: it.qty, name: it.name || '', brand: it.brand || '', summary: it.summary || '' }; });
    // 给对话页/云端的上下文：原问题、上次清单、上次回答、原会话 id（让「改动」有记忆）
    const payload = {
      feedback: feedback,
      lastItems: lastItems,
      origText: (this.data.origText || '').slice(0, 800),
      lastReply: (this.data.reply || '').slice(0, 800),
      conversationId: this.data.conversationId || '',
      convMsgId: this.data.convMsgId || 0,
      taskId: this.data.taskId || '',
      files: (this.data.files || []).slice(0, 4)
    };
    try { wx.setStorageSync('ai.pendingRegen', JSON.stringify(payload)); } catch (e) {}
    // 回到 AI 配单的「原对话」：本页是从宿主页 AI 栏 navigateTo 进来的，navigateBack 即可回到宿主页；
    // 同时置 pending=ai，宿主页 onShow 会切到 AI 栏；对话页 onShow 会取走 ai.pendingRegen 并发送。
    try {
      const prev = (getCurrentPages() || []).slice(-2, -1)[0] || null;
      if (prev && prev.route === tabHost.HOST_ROUTE) {
        try { tabHost.setPending('ai'); } catch (e) {}
        wx.navigateBack({ delta: 1, fail: function () { tabHost.goTab('ai'); } });
        return;
      }
    } catch (e) {}
    try { tabHost.goTab('ai'); } catch (e) { wx.navigateBack({ delta: 1 }); }
  },

  // ── 加入购物车（复用现有 cart：同款同单位合并，价格按身份已在服务端回填）──
  // v1.6.74：把「同产���同单位」的商品转成购物车条目
  _toProduct(it) {
    return {
      id: it.productId, model: it.model, brand: it.brand || '', name: it.name || '',
      categoryId: it.categoryId || '', unit: it.unit || '', summary: it.summary || '',
      retailPrice: it.price ? it.price.retailPrice : null,
      wholesalePrice: it.price ? it.price.wholesalePrice : null,
      dealerPrice: it.price ? it.price.dealerPrice : null,   // v1.6.22：AI 清单最多工程商价，经销商价恒 null
      images: it.image ? [it.image] : []
    };
  },

  _addAll() {
    const items = this.data.items || [];
    const ok = items.filter(function (it) { return it.matched && it.productId; });
    if (!ok.length) { wx.showToast({ title: '清单里没有匹配到的商品', icon: 'none' }); return 0; }
    // v1.6.74：本次清单要加购时，先移除「上一份清单加过的」条目（只动我们自己加过的，不碰用户手动加购的）
    const oldKeys = this.data.cartKeys || [];
    if (oldKeys.length) {
      try { cart.removeByKeys(oldKeys); } catch (e) {}
    }
    let added = 0;
    const newKeys = [];
    const that = this;
    ok.forEach(function (it) {
      try { cart.addToCart(that._toProduct(it), it.unit || '', Number(it.qty) || 1); added++; newKeys.push(listKeyOf(it)); } catch (err) {}
    });
    this.setData({ cartKeys: newKeys });
    return added;
  },

  // v1.6.74：清单内容变了（重新生成 / 删行 / 改数量）且「这份清单已经加过购物车」→ 购物车跟着换新，
  //   否则会出现：清单上是新型号、购物车里还是旧型号；或直接开单混进旧型号。
  _syncCartIfAdded() {
    if (!(this.data.cartKeys || []).length) return;
    try {
      const ok = (this.data.items || []).filter(function (it) { return it.matched && it.productId; });
      try { cart.removeByKeys(this.data.cartKeys); } catch (e) {}
      const newKeys = [];
      const that = this;
      ok.forEach(function (it) {
        try { cart.addToCart(that._toProduct(it), it.unit || '', Number(it.qty) || 1); newKeys.push(listKeyOf(it)); } catch (err) {}
      });
      this.setData({ cartKeys: newKeys });
    } catch (e) {}
  },

  addToCart() {
    const n = this._addAll();
    if (n) wx.showToast({ title: '已加入购物车 ' + n + ' 款', icon: 'none' });
  },

  // ===== v1.6.22：导出清单表格（只带工程商价，不含经销商价） =====
  // v1.6.74：优先用主包内的 xlsx-lite（轻量、不依赖 admin 分包那 880KB 的 SheetJS 能不能在 ai 分包加载），
  //   失败才回落 SheetJS 写；两者都没有时给出具体「加载失败原因」。
  exportList() {
    const items = this.data.items || [];
    if (!items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    wx.showLoading({ title: '生成表格…' });
    try {
      const fp = wx.env.USER_DATA_PATH + '/AI配单清单.xlsx';
      const fs = wx.getFileSystemManager();
      // ① 轻量版（xlsx-lite）—— 只写文本/数字 + 列宽，够配单清单用
      if (XL) {
        let b64 = '';
        try { b64 = buildListXlsx(items); } catch (err) { b64 = ''; }
        if (b64) {
          fs.writeFile({
            filePath: fp, data: b64, encoding: 'base64',
            success: () => this._saveOrOpen(fp, 'AI配单清单.xlsx'),
            fail: (err) => { wx.hideLoading(); wx.showModal({ title: '写入表格失败', content: '生成后写入本地失败：' + ((err && err.errMsg) || '未知原因'), showCancel: false }); }
          });
          return;
        }
        // xlsx-lite 构建失败 → 继续尝试 SheetJS
      }
      // ② 回落 SheetJS 写
      if (loadXLSX()) {
        const header = ['品牌', '类别', '型号', '参数', '数量', '单价', '小计', '名称', '单位', '选择理由', '匹配状态'];
        const aoa = [header];
        items.forEach(function (it) {
          const up = it.price ? (it.price.wholesalePrice != null ? it.price.wholesalePrice : it.price.unitPrice) : null;
          const qty = Number(it.qty) || 0;
          aoa.push([
            it.brand || '', itemCategoryText(it), it.model || '', paramTextOfItem(it), qty,
            up != null ? up : '', up != null ? (up * qty) : '',
            it.name || '', it.unit || '',
            it.reason || '', it.matched ? '已匹配' : '未匹配（需人工确认）'
          ]);
        });
        const ws = XLSX.utils.aoa_to_sheet(aoa);
        ws['!cols'] = header.map(function (h) { return { wch: h === '型号' ? 22 : (h === '名称' || h === '选择理由' ? 30 : (h === '参数' ? 40 : (h === '类别' ? 14 : (h === '数量' || h === '单位' ? 8 : 12)))) }; });
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '配单清单');
        const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
        const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
        fs.writeFile({
          filePath: fp, data: buf,
          success: () => this._saveOrOpen(fp, 'AI配单清单.xlsx'),
          fail: () => { wx.hideLoading(); wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
        });
        return;
      }
      // ③ 两个库都没加载到：如实告知原因（旧版看不到根因）
      wx.hideLoading();
      const why = XLSX_ERR ? ('表格引擎不可用（' + XLSX_ERR.slice(0, 40) + '）') : '未找到表格引擎（xlsx-lite / SheetJS）';
      wx.showModal({ title: '导出失败', content: why + '\n请升级到最新版本后重试；也可先用「复制清单」粘贴到表格。', showCancel: false });
    } catch (e) { wx.hideLoading(); wx.showToast({ title: '生成失败：' + ((e && e.message) || '').slice(0, 24), icon: 'none' }); }
  },

  // ===== v1.6.22 → v1.8.110：原表基础上修改（默认口径）=====
  // 用户给的是造价表/工程量清单（已有别的品牌的型号、参数、工程量、单价）：
  //   ① 除非明确要求「另出一张 / 单独出一张 / 拆开」，一律「原表基础上修改」——
  //      原表所有原有行列（名称/品牌/型号/参数/工程量/单价/备注）**原样保留不动**（不覆盖旧型号、不重建表），
  //      只在右侧追加四列：我们的品牌 / 我们的型号 / 我们的参数 / 我们的数量，每个原行对应一行我们的选型。
  //   ② 定位原行：优先 rowIndex（原表第几行，1 起），其次 origModel，再按原表顺序（第 N 行对第 N 项）兜底。
  //   ③ 列宽按内容自适应，追加列标注头色以便一眼区分「原表列 / 我们的列」。
  async exportReplaced() {
    const items = this.data.items || [];
    if (!items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    const src = this._origMeta();
    if (!src) { wx.showToast({ title: '本次没有上传造价表（xlsx/csv），请先上传原件', icon: 'none' }); return; }
    // v1.8.128：★ 首选云函数服务端生成（不依赖小程序端 JS 表格引擎：不用加载/更新 881KB SheetJS）；
    //   云函数失败（未部署/网络/fileID 过期）再回落本地 SheetJS 逻辑，保证导得出来。
    if (src.fileID) {
      const done = await this._exportReplacedByCloud(src, items);
      if (done) return;
    }
    if (!loadXLSX()) { wx.showModal({ title: '读取表格失败', content: '表格引擎（SheetJS）未加载：' + (XLSX_ERR || '未知原因').slice(0, 60) + '。\n请升级到最新版本后重试。', showCancel: false }); return; }
    const that = this;
    wx.showLoading({ title: '读取原表…', mask: true });
    try {
      const fs = wx.getFileSystemManager();
      const buf = await this._readOrigBuf(src);
      const wb = XLSX.read(buf, { type: 'array' });
      const wsName = wb.SheetNames[0];
      const ws = wb.Sheets[wsName];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
      if (!aoa.length) throw new Error('原表为空');
      // v1.8.110：默认「原表基础上修改」——原表原有行列原样保留，只在右侧追加我们的列（_appendOurCols）
      const res = _appendOurCols(aoa, items);
      // v1.8.111：缺项检查（原表有的项目没被清单覆盖）
      // v1.8.128：缺项不再弹窗拦导出 —— 这些行「我们的列」留空，导出后提示数量
      const missN = (res.missing || []).length;
      const nws = XLSX.utils.aoa_to_sheet(res.aoa);
      const cols = (ws['!cols'] || []).slice();
      [res.C_BRAND, res.C_MODEL, res.C_PARAM, res.C_QTY].forEach(function (c) {
        let w = 8;
        for (let i = res.headIdx; i < res.aoa.length; i++) {
          const v = String((res.aoa[i] || [])[c] == null ? '' : res.aoa[i][c]);
          let l = 0; for (let j = 0; j < v.length; j++) l += v.charCodeAt(j) > 255 ? 2 : 1;
          if (l > w) w = l;
        }
        cols[c] = { wch: Math.min(w + 2, 48) };
      });
      nws['!cols'] = cols;
      const nwb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(nwb, nws, wsName || 'Sheet1');
      const out = XLSX.write(nwb, { type: 'array', bookType: 'xlsx' });
      const obuf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      // v1.8.126：导出文件名沿用原表名（如「卫生服务中心…清单_已增补我们的型号.xlsx」），一眼看出是在原表上改的
      const outName = String(src.name || '原表').replace(/\.(xlsx?|csv)$/i, '') + '_已增补我们的型号.xlsx';
      const fp = wx.env.USER_DATA_PATH + '/' + outName;
      fs.writeFile({ filePath: fp, data: obuf, success: () => {
        that._saveOrOpen(fp, outName);
        const _tip = missN ? ('已增补 ' + res.changed + ' 行（另有 ' + missN + ' 行原表项目暂无对应，已留空）') : ('已增补 ' + res.changed + ' 行');
        setTimeout(function () { try { wx.showToast({ title: _tip, icon: 'none', duration: 2500 }); } catch (eT) {} }, 400);
      }, fail: () => { wx.hideLoading(); wx.showToast({ title: '生成失败，请重试', icon: 'none' }); } });
    } catch (e) { wx.hideLoading(); wx.showToast({ title: '读取原表失败：' + ((e && e.message) || '').slice(0, 30), icon: 'none' }); }
  },

  // v1.8.128：云函数 tableMerge 生成「原表 + 我们的列」—— 服务端读原表/追加列/上传，客户端只下载打开。
  //   成功返回 true；任一步失败返回 false（调用方回落本地 SheetJS）。
  async _exportReplacedByCloud(src, items) {
    const that = this;
    try {
      wx.showLoading({ title: '生成原表增补…', mask: true });
      const cloud = require('../../utils/cloud');
      const slim = (items || []).map(function (it) {
        return {
          brand: it.brand || '', model: it.model || '', qty: it.qty || 1, matched: it.matched !== false,
          origModel: it.origModel || '', origName: it.origName || '',
          rowIndex: it.rowIndex != null ? it.rowIndex : null, origQty: it.origQty != null ? it.origQty : null,
          // v1.8.133：程序解析出的确定性原表行锚点（一对一落到原表原行）
          origRowNo: it.origRowNo != null ? it.origRowNo : null,
          origRowOrdinal: it.origRowOrdinal != null ? it.origRowOrdinal : null,
          origSeq: it.origSeq != null ? it.origSeq : null,
          origDesc: it.origDesc || '', origUnit: it.origUnit || '',
          param: paramTextOfItem(it) || it.summary || ''
        };
      });
      const r = await cloud.callFunction('tableMerge', { fileID: src.fileID, name: src.name || '', items: slim });
      if (!r || !r.success || !r.fileID) {
        wx.hideLoading();
        console.warn('[exportReplaced] 云端生成失败，回落本地：', (r && r.errMsg) || 'no fileID');
        return false;
      }
      const dl = await wx.cloud.downloadFile({ fileID: r.fileID });
      const fs = wx.getFileSystemManager();
      const outName = r.outName || (String(src.name || '原表').replace(/\.(xlsx?|csv)$/i, '') + '_已增补我们的型号.xlsx');
      const fp = wx.env.USER_DATA_PATH + '/' + outName;
      await new Promise(function (resolve, reject) { fs.copyFile({ srcPath: dl.tempFilePath, destPath: fp, success: resolve, fail: reject }); });
      that._saveOrOpen(fp, outName);
      const missN = (r.missing || []).length;
      const tip = missN ? ('已增补 ' + (r.changed || 0) + ' 行（另有 ' + missN + ' 行原表项目暂无对应，已留空）') : ('已增补 ' + (r.changed || 0) + ' 行');
      setTimeout(function () { try { wx.showToast({ title: tip, icon: 'none', duration: 2500 }); } catch (eT) {} }, 400);
      return true;
    } catch (eC) {
      try { wx.hideLoading(); } catch (eH) {}
      console.warn('[exportReplaced] 云端生成异常，回落本地：', (eC && eC.message) || eC);
      return false;
    }
  },

  // v1.8.111：确保结果页拿得到「上传的原件」——AI 会改写附件记录（去掉本地 tempFilePath / 换 fileID），
  //   一旦拿不到原件，导出就退化成「另出一张清单」，看起来「没在原表基础上出」。
  //   做法：优先用本地原件 path（上传时记下的），没有就按 ai.origFile 里的 fileID / 会话里的 fileID 重新下载一份。
  _origMeta(filesArg) {
    // 返回 { name, path, fileID } —— 按优先级取（v1.8.126：可显式传 files，onLoad 里 setData 后 data 可能还没生效）
    const files = filesArg || this.data.files || [];
    let m = null;
    files.forEach(function (f) { if (f && /\.(xlsx?|csv)$/i.test(f.name || '') && (f.path || f.fileID)) m = m || { name: f.name || '原表.xlsx', path: f.path || '', fileID: f.fileID || '' }; });
    try {
      const saved = wx.getStorageSync('ai.origFile') || '';
      if (saved) {
        const g = typeof saved === 'string' ? JSON.parse(saved) : saved;
        if (g && (g.path || g.fileID)) m = m || { name: g.name || '原表.xlsx', path: g.path || '', fileID: g.fileID || '' };
      }
    } catch (e) {}
    return m;
  },
  async _readOrigBuf(meta) {
    const fs = wx.getFileSystemManager();
    // ① 本地原件（上传时记下的 path）—— 最稳
    if (meta && meta.path) {
      try {
        const buf = await new Promise(function (resolve, reject) { fs.readFile({ filePath: meta.path, success: function (r) { resolve(r.data); }, fail: reject }); });
        if (buf && buf.byteLength) return buf;
      } catch (eP) {}
    }
    // ② 云端 fileID 下载
    if (meta && meta.fileID) {
      const dl = await wx.cloud.downloadFile({ fileID: meta.fileID });
      const buf = await new Promise(function (resolve, reject) { fs.readFile({ filePath: dl.tempFilePath, success: function (r) { resolve(r.data); }, fail: reject }); });
      return buf;
    }
    // ③ 扫描本地压缩包（老 data 没记 path/fileID 时）
    try { const list = fs.readdirSync(wx.env.USER_DATA_PATH); } catch (e) {}
    throw new Error('找不到上传的原件（请重新上传一次原表）');
  },

  // v1.8.111：仅当用户明确要求「另出一张 / 单独出一张 / 拆开」时才走「只输出我们的配单清单」（exportList 已有）
  exportSeparate() {
    if (!this.data.files || !this.data.files.length) { wx.showToast({ title: '本次没有上传原件', icon: 'none' }); return; }
    this.exportList();
  },

  _saveOrOpen(filePath, name) {
    wx.hideLoading();
    const openDoc = () => {
      wx.openDocument({
        filePath: filePath, fileType: 'xlsx', showMenu: true,
        success: () => { /* 已打开 */ },
        fail: (err) => { wx.showModal({ title: '打开表格失败', content: '文件已生成在本地，但打开失败：' + ((err && err.errMsg) || '未知原因') + '\n可到「聊天文件」里找，或重试。', showCancel: false }); }
      });
    };
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({ filePath: filePath, success: () => wx.showToast({ title: '已保存：' + (name || '表格'), icon: 'success' }), fail: () => openDoc() });
    } else { openDoc(); }
  },

  // 直接开单：加到购物车 → 去确认下单页（现有流程，人工确认后再提交）
  directOrder() {
    const n = this._addAll();
    if (!n) return;
    wx.navigateTo({ url: '/pages/order/confirm' });
  }
}));

// v1.8.110：原表基础上追加我们的列 —— 纯逻辑（不依赖 wx/SheetJS），供结果页与守门共用。
//   输入：原表 aoa（二维数组）、清单 items（含 model/brand/qty/rowIndex/origModel）
//   输出：{ aoa, headIdx, baseW, changed, cols }（原表原有单元格原样保留，只在右侧追加 4 列）
function _appendOurCols(aoa, items) {
  // v1.8.133：与云函数 tableMerge.appendOurCols 同口径 —— 行锚点一对一打分匹配，
  //   不再把 rowIndex 当物理行偏移、不再把冲突项顺延到任意非空行（详见 tableMerge 注释）。
  const cellText = function (v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); };
  const posNum = function (v) { const n = Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return isFinite(n) && n > 0 ? n : 0; };
  const normKey = function (s) { return cellText(s).toLowerCase().replace(/[\s()（）*×·\-_/]/g, ''); };
  // v1.8.140：与 tableMerge 同口径 —— 名称关键词相似度（配套件不抢占原表行，见云函数注释）
  const STOP_RE = /^(安装|敷设|布放|布线|调试|测试|施工|工程|系统|项目|材料|辅材|配件|以及|综合)$/;
  const tokensOf = function (s) {
    const segs = String(s || '').match(/[A-Za-z0-9]+|[\u4e00-\u9fa5]{2,}/g) || [];
    const out = [];
    segs.forEach(function (seg) {
      if (/^[A-Za-z0-9]+$/.test(seg)) { out.push(seg.toLowerCase()); return; }
      for (let i = 0; i + 1 < seg.length; i++) out.push(seg.slice(i, i + 2));
    });
    return out.filter(function (t) { return t && !STOP_RE.test(t); });
  };
  const nameSimScore = function (a, b) {
    const ta = tokensOf(a), tb = tokensOf(b);
    if (!ta.length || !tb.length) return 0;
    const seen = {}; const hit = {}; let n = 0;
    tb.forEach(function (t) { seen[t] = true; });
    ta.forEach(function (t) { if (seen[t] && !hit[t]) { hit[t] = true; n++; } });
    return n;
  };
  const findCol = function (head, re, ex) {
    for (let i = 0; i < head.length; i++) if (re.test(head[i]) && !(ex && ex.test(head[i]))) return i;
    return -1;
  };
  aoa = (aoa || []).map(function (r) { return (r || []).slice(); });
  if (!aoa.length) return { aoa: aoa, headIdx: 0, baseW: 0, changed: 0, head: [], missing: [], unmatched: 0 };
  let headIdx = -1;
  // v1.8.140：与 tableMerge 同口径 —— 表头行识别加固（标题行含「工程量清单」不再误判）
  let headHits = -1;
  const HEAD_RE = /序号|项目名称|品名|设备名称|名称|特征描述|项目特征|规格|型号|品牌|单位|工程量|数量|no\.?|name|spec|qty|unit/i;
  for (let hi = 0; hi < Math.min(aoa.length, 10); hi++) {
    const hits = (aoa[hi] || []).filter(function (h) { return HEAD_RE.test(String(h || '')); }).length;
    if (hits >= 2 && hits > headHits) { headHits = hits; headIdx = hi; }
  }
  if (headIdx < 0) {
    for (let hi = 0; hi < Math.min(aoa.length, 6); hi++) {
      if ((aoa[hi] || []).some(function (h) { return /型号|品牌|名称|项目名称|规格|序号|工程量/i.test(String(h || '')); })) { headIdx = hi; break; }
    }
  }
  if (headIdx < 0) headIdx = 0;
  const head = (aoa[headIdx] || []).map(function (h) { return String(h || ''); });
  let baseW = head.length;
  for (let ri = 0; ri < aoa.length; ri++) { if ((aoa[ri] || []).length > baseW) baseW = aoa[ri].length; }
  const idxSeq = findCol(head, /^序号$|^序$|^no\.?$/i, /商品|产品/);
  const idxName = findCol(head, /项目名称|品名|设备名称|名称|name/i, /品牌|公司|单位|类别/);
  const idxDesc = findCol(head, /特征描述|项目特征|规格参数|描述|参数|spec/i, /名称/);
  const idxBrand = findCol(head, /投标品牌|品牌|brand/i, /名称/);
  const idxModel = findCol(head, /投标型号|规格型号|型号|model/i, /品牌/);
  const idxUnit = findCol(head, /^单位$|计量单位|unit/i, /名称/);
  const idxQty = findCol(head, /工程量|工程数量|数量|qty/i, /单价|合价|合计|金额/);
  const C_BRAND = baseW, C_MODEL = baseW + 1, C_PARAM = baseW + 2, C_QTY = baseW + 3;
  while (aoa[headIdx].length < baseW) aoa[headIdx].push('');
  aoa[headIdx][C_BRAND] = '我们的品牌';
  aoa[headIdx][C_MODEL] = '我们的型号';
  aoa[headIdx][C_PARAM] = '我们的参数';
  aoa[headIdx][C_QTY] = '我们的数量';
  // v1.8.111：数据行判定 —— 必须有「项目名称」+「工程量（数字）」，排除子表头（主材费/辅材费…）、小计/合计行
  const dataRows = [];
  for (let i = headIdx + 1; i < aoa.length; i++) {
    const row = aoa[i] || [];
    const nm = idxName >= 0 ? cellText(row[idxName]) : '';
    if (!nm) continue;
    if (/小计|合计|总计|备注|说明|主材费|辅材费|人工费|其他费/.test(nm)) continue;
    let qty = idxQty >= 0 ? posNum(row[idxQty]) : 0;
    if (!qty && idxUnit >= 0) {
      for (let k = idxUnit + 1; k < Math.min(row.length, idxUnit + 4); k++) {
        const n = posNum(row[k]);
        if (n) { qty = n; break; }
      }
    }
    if (!(qty > 0)) continue;
    dataRows.push({
      idx: i,
      seq: idxSeq >= 0 ? posNum(row[idxSeq]) : 0,
      name: nm,
      desc: idxDesc >= 0 ? cellText(row[idxDesc]).slice(0, 120) : '',
      brand: idxBrand >= 0 ? cellText(row[idxBrand]) : '',
      model: idxModel >= 0 ? cellText(row[idxModel]) : '',
      unit: idxUnit >= 0 ? cellText(row[idxUnit]) : '',
      qty: qty
    });
  }
  function scoreOf(it, d, k) {
    let sc = 0;
    const rn = Number(it.origRowNo);
    const nameHit = !!(it.origName && cellText(it.origName) === d.name);
    const seqHit = !!(it.origSeq != null && Number(it.origSeq) > 0 && d.seq > 0 && Number(it.origSeq) === d.seq);
    const descPre = cellText(it.origDesc || '').slice(0, 16);
    const descHit = !!(descPre && d.desc && d.desc.indexOf(descPre) === 0);
    if (isFinite(rn) && rn >= 1 && d.idx + 1 === rn && (nameHit || seqHit || descHit || Number(it.origQty) === d.qty)) sc += 100;
    else if (isFinite(rn) && rn >= 1 && Math.abs((d.idx + 1) - rn) <= 1) sc += 2;
    if (seqHit) sc += 40;
    if (nameHit) sc += 30;
    const mdl = cellText(it.origModel);
    if (mdl && normKey(mdl) === normKey(d.model) && normKey(mdl) !== normKey(d.brand)) sc += 25;
    if (descHit) sc += 20;
    if (it.origQty != null && Number(it.origQty) > 0 && Number(it.origQty) === Number(d.qty)) sc += 15;
    if (it.origUnit && d.unit && cellText(it.origUnit) === cellText(d.unit)) sc += 5;
    // v1.8.140：名称关键词相似度（与 tableMerge 同口径）
    const nsim = nameSimScore((it.origName || '') + ' ' + (it.model || '') + ' ' + (it.name || ''), d.name + ' ' + d.desc);
    if (nsim >= 2) sc += 16; else if (nsim >= 1) sc += 10;
    const ord = it.origRowOrdinal != null ? Number(it.origRowOrdinal) : (it.rowIndex != null ? Number(it.rowIndex) : null);
    if (ord >= 1 && dataRows[ord - 1] && dataRows[ord - 1].idx === d.idx) sc += 12;
    if (dataRows[k] && dataRows[k].idx === d.idx) sc += 6; // 纯顺序兜底
    return sc;
  }
  const cands = [];
  (items || []).forEach(function (it, k) {
    if (!it || it.matched === false) return;
    const order = dataRows.map(function (d, di) { return { di: di, sc: scoreOf(it, d, k) }; });
    order.sort(function (a, b) { return b.sc - a.sc || a.di - b.di; });
    cands.push({ it: it, k: k, order: order });
  });
  cands.sort(function (a, b) { return (b.order[0].sc - a.order[0].sc) || (a.k - b.k); });
  const used = {};
  const extraItems = [];
  let changed = 0, unmatched = 0;
  cands.forEach(function (c) {
    // v1.8.140：无强锚定的项必须有真实信号（≥15）才落行 —— 纯顺序分（12/6）不再足以落行，
    //   配套件（原表无对应行，如 ODF 空箱）判为 extra，不抢占原表行
    const best = c.order[0] ? c.order[0].sc : 0;
    const floor = best >= 25 ? Math.max(25, Math.floor(best * 0.5)) : 15;
    let pick = null;
    for (let j = 0; j < c.order.length; j++) {
      const o = c.order[j];
      if (used[o.di]) continue;
      if (o.sc < floor) break;
      pick = o;
      break;
    }
    if (!pick) {
      unmatched++;
      extraItems.push({
        name: cellText(c.it.name) || cellText(c.it.model),
        model: cellText(c.it.model),
        brand: cellText(c.it.brand || ''),
        qty: Number(c.it.qty) > 0 ? Number(c.it.qty) : 1,
        param: paramTextOfItem(c.it) || cellText(c.it.summary || '')
      });
      return;
    }
    used[pick.di] = true;
    const it = c.it;
    const r = dataRows[pick.di].idx;
    const row = (aoa[r] || []).slice();
    while (row.length <= C_QTY) row.push('');
    row[C_BRAND] = it.brand || '';
    row[C_MODEL] = it.model || '';
    row[C_PARAM] = paramTextOfItem(it) || it.summary || '';
    // v1.8.111：★ 我们的数量以「原表该行工程量」为准（原表有值就用原表值，保证与原表工程量一致；原表空才用清单 qty）
    let oq = idxQty >= 0 ? row[idxQty] : '';
    const oqNum = Number(String(oq == null ? '' : oq).replace(/[^0-9.]/g, ''));
    if (isFinite(oqNum) && oqNum > 0) oq = oqNum;
    else if (it.origQty != null && Number(it.origQty) > 0) oq = Number(it.origQty);
    else oq = it.qty || 1;
    row[C_QTY] = oq;
    aoa[r] = row;
    changed++;
  });
  // v1.8.111：★ 缺项 —— 原表数据行（非小计/非备注行）里没有任何「我们的型号」的行
  const missing = [];
  dataRows.forEach(function (d, di) {
    if (used[di]) return;
    missing.push({ rowNo: d.idx + 1, name: d.name, qty: String(d.qty) });
  });
  // v1.8.140：★ 原表无对应行的项（配套件）追加到表尾（与 tableMerge 同口径）
  (extraItems || []).forEach(function (x) {
    const row = [];
    for (let c = 0; c <= C_QTY; c++) row.push('');
    if (idxName >= 0) row[idxName] = '【补充】' + (x.name || x.model || '');
    if (idxQty >= 0) row[idxQty] = x.qty || 1;
    row[C_BRAND] = x.brand || '';
    row[C_MODEL] = x.model || '';
    row[C_PARAM] = x.param || '';
    row[C_QTY] = x.qty || 1;
    aoa.push(row);
  });
  return { aoa: aoa, headIdx: headIdx, baseW: baseW, changed: changed, head: head, C_BRAND: C_BRAND, C_MODEL: C_MODEL, C_PARAM: C_PARAM, C_QTY: C_QTY, missing: missing, unmatched: unmatched, extraItems: extraItems };
}

if (typeof module !== 'undefined' && module.exports) module.exports._appendOurCols = _appendOurCols;
