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
  try { XLSX = require('../admin/vendor/xlsx.full.min.js'); XLSX_ERR = ''; } catch (e) { XLSX = null; XLSX_ERR = (e && e.message) || String(e); }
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
    let items = [], reply = '';
    try {
      const raw = wx.getStorageSync('ai.editItems');
      const d = typeof raw === 'string' ? JSON.parse(raw) : raw;
      items = (d && d.items) || [];
      reply = (d && d.reply) || '';
      this.setData({ origText: (d && d.origText) || '', files: (d && d.files) || [], lastReply: (d && d.lastReply) || '', history: (d && d.history) || [], conversationId: (d && d.conversationId) || '', convMsgId: (d && d.convMsgId) || 0, taskId: (d && d.taskId) || '' });
    } catch (e) {}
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

  // ===== v1.6.22：工程造价表原地替换 —— 在原表上把其他品牌型号换成我们的型号/参数 =====
  // 用户给的是造价表（已有别的品牌型号参数）：读原 xlsx → 按清单的 rowIndex / origModel 定位到原行 →
  // 只改该行的「型号/品牌/名称/规格参数」列，其余列（数量/单价/备注等）保留 → 另存为新文件。
  async exportReplaced() {
    if (!loadXLSX()) { wx.showModal({ title: '读取表格失败', content: '表格引擎（SheetJS）未加载：' + (XLSX_ERR || '未知原因').slice(0, 60) + '。\n请升级到最新版本后重试。', showCancel: false }); return; }
    const items = this.data.items || [];
    if (!items.length) { wx.showToast({ title: '清单为空', icon: 'none' }); return; }
    const files = this.data.files || [];
    const src = files.find(function (f) { return f && f.fileID && /\.(xlsx?|csv)$/i.test(f.name || ''); });
    if (!src) { wx.showToast({ title: '本次没有上传造价表（xlsx/csv），请先上传原件', icon: 'none' }); return; }
    const that = this;
    wx.showLoading({ title: '读取原表…', mask: true });
    try {
      const dl = await wx.cloud.downloadFile({ fileID: src.fileID });
      const fs = wx.getFileSystemManager();
      const buf = await new Promise(function (resolve, reject) {
        fs.readFile({ filePath: dl.tempFilePath, success: function (r) { resolve(r.data); }, fail: reject });
      });
      const wb = XLSX.read(buf, { type: 'array' });
      const wsName = wb.SheetNames[0];
      const ws = wb.Sheets[wsName];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
      if (!aoa.length) throw new Error('原表为空');
      // v1.8.109：★★ 表头识别要「扫前几行」—— 工程造价表第 1 行往往是标题（如「园区全网覆盖系统」），
      //   第 2/3 行才是表头（含「投标品牌 / 投标型号 / 单位 / 工程量」）；原代码只看 aoa[0] → 一个列都没识别到 →
      //   原表替换 0 行（用户看替换结果时「数量没了/没替换」）。
      let headIdx = -1;
      for (let hi = 0; hi < Math.min(aoa.length, 6); hi++) {
        const hrow = (aoa[hi] || []).map(function (h) { return String(h || ''); });
        if (hrow.some(function (h) { return /型号|品牌|名称|项目名称|规格/i.test(h); })) { headIdx = hi; break; }
      }
      if (headIdx < 0) headIdx = 0;
      const head = (aoa[headIdx] || []).map(function (h) { return String(h || ''); });
      const idxModel = head.findIndex(function (h) { return /型号|规格型号|model/i.test(h); });
      const idxBrand = head.findIndex(function (h) { return /品牌|brand/i.test(h); });
      const idxName = head.findIndex(function (h) { return /名称|品名|name/i.test(h); });
      const idxSpec = head.findIndex(function (h) { return /规格|参数|规格型号|描述|spec|param/i.test(h) && !/型号/i.test(h); });
      let changed = 0;
      items.forEach(function (it) {
        if (!it.matched) return;
        // 定位原行：优先 rowIndex（原表第几行，1 起），否则按 origModel 匹配
        let r = -1;
        if (it.rowIndex != null && Number(it.rowIndex) >= 2 && Number(it.rowIndex) <= aoa.length) r = Number(it.rowIndex) - 1;
        if (r < 0 && it.origModel && idxModel >= 0) {
          for (let i = headIdx + 1; i < aoa.length; i++) {
            if (String(aoa[i][idxModel] || '').trim() === String(it.origModel).trim()) { r = i; break; }
          }
        }
        if (r < 0 || r >= aoa.length) return;
        const row = aoa[r].slice();
        while (row.length <= Math.max(idxModel, idxBrand, idxName, idxSpec)) row.push('');
        // 原地替换为我们的型号 / 品牌 / 名称 / 规格参数；其余列（数量/单价/备注等）保留
        if (idxModel >= 0) row[idxModel] = it.model || '';
        if (idxBrand >= 0) row[idxBrand] = it.brand || '';
        if (idxName >= 0) row[idxName] = it.name || '';
        if (idxSpec >= 0) row[idxSpec] = it.params || it.summary || '';
        // v1.8.109：★ 数量列（工程量/数量）—— 原表有值就保留；为空则用清单 qty 回填（别让替换后「数量没了」）
        const idxQty = head.findIndex(function (h) { return /工程量|数量|qty/i.test(h); });
        if (idxQty >= 0) {
          while (row.length <= idxQty) row.push('');
          if (row[idxQty] === '' || row[idxQty] == null) row[idxQty] = it.qty || 1;
        }
        aoa[r] = row;
        changed++;
      });
      const nws = XLSX.utils.aoa_to_sheet(aoa);
      const nwb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(nwb, nws, wsName || 'Sheet1');
      const out = XLSX.write(nwb, { type: 'array', bookType: 'xlsx' });
      const obuf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fp = wx.env.USER_DATA_PATH + '/造价表_已替换型号.xlsx';
      fs.writeFile({ filePath: fp, data: obuf, success: () => {
        that._saveOrOpen(fp, '造价表_已替换型号.xlsx');
        wx.showToast({ title: '已替换 ' + changed + ' 行', icon: 'none' });
      }, fail: () => { wx.hideLoading(); wx.showToast({ title: '生成失败，请重试', icon: 'none' }); } });
    } catch (e) { wx.hideLoading(); wx.showToast({ title: '读取原表失败：' + ((e && e.message) || '').slice(0, 30), icon: 'none' }); }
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
