const { themed } = require('../../utils/theme');
// pages/admin/import.js
// 管理员上传产品：选 xlsx 模版 → SheetJS 解析 → 预览（含重复项） → 选模式（增加/覆盖） → 提交。
// 覆盖模式遇到相同「类别+型号」会二次确认是否覆盖。
const { CATEGORIES } = require('../../utils/constants');
const { isAdmin } = require('../../utils/auth');
const { getProducts, importProducts } = require('../../services/product');
const { callFunction } = require('../../utils/cloud');

// XLSX 解析库随页面放在 ./vendor/ 下（与「报价单导出」共用同一份）。
// 必须用 try/catch 包住：一旦 require 抛错，本文件的 Page() 就不会被注册，
// 微信会直接渲染一页空白、且不抛任何可读错误——排查成本极高。这里兜住并给出提示。
let XLSX = null;
try {
  XLSX = require('./vendor/xlsx.full.min.js');
} catch (e) {
  XLSX = null;
  console.error('[import] xlsx 解析库加载失败，请检查 pages/admin/vendor/xlsx.full.min.js', e);
}

// 与《产品上传模版》列头一一对应
const HEADER_MAP = {
  '品牌': 'brand',
  '产品类别': 'categoryName',
  '型号': 'model',
  '参数': 'summary',          // 参数列 = 卡片显示的一行参数（对应 product.summary）
  '详细参数': 'paramsRaw',     // 详细参数列 = 详情页详参（对应 product.params）
  '规格': 'unitRaw',
  '单位': 'unitRaw',
  '零售价': 'retailPrice',
  '成本价': 'wholesalePrice',
  '经销商价': 'dealerPrice',
  '库存': 'stock',
  '图片': 'imagesRaw'
};

// 模版自带的示例行（品牌A / 品牌B …），导入前应替换为真实产品
const SAMPLE_BRAND = /^品牌[A-Za-z]$/;
// 未分类桶 id（与商品管理页 UNCAT_ID、云端 importProducts 的 validCatIds 同值）
const UNCAT_ID = '__uncat__';

function parseParams(str) {
  if (!str) return [];
  const out = [];
  String(str).split(/[；;]/).forEach((seg) => {
    const i = seg.indexOf('：');
    const j = seg.indexOf(':');
    const idx = i >= 0 ? i : j;
    if (idx < 0) return;
    const label = seg.slice(0, idx).trim();
    const value = seg.slice(idx + 1).trim();
    if (label && value) out.push({ label, value });
  });
  return out;
}

// 数值解析：**空单元格返回空串，不是 0**。
// 🚨 2026-11-03（审计 P0-8）：原来 `Number('') === 0`，Excel 里只填了型号和零售价、
//    成本价留空时，导入会把成本价/经销商价刷成 0。覆盖模式按型号 update 整条，
//    等于「改一次零售价、全库成本价归零」，再叠加下单取价就是 0 元订单。
//    空 = 不改这一档（与「价格管理」页的口径一致），只有真的填了 0 才写 0。
function toNum(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' && v.trim() === '') return '';
  const n = Number(v);
  return isFinite(n) ? n : '';
}

// 粘贴的 Excel 数据：单元格间是制表符，行间是换行（兼容末尾空行 / CRLF）
function textToMatrix(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.split('\t'));
}

// 把某一行当作表头，建立「字段 → 列号」映射
function buildHeaderIndex(row) {
  const idx = {};
  (row || []).forEach((h, i) => {
    const key = HEADER_MAP[String(h).trim()];
    if (key && !(key in idx)) idx[key] = i;
  });
  return idx;
}

// 定位真正的表头行。
// 官方《产品上传模版》第 1 行是标题说明、第 2 行才是表头；且第 2 张表「填写说明」
// 里也有「型号」二字。所以不能固定取第 1 行，而是按「命中模版列头的数量」打分：
// 取分数最高的一行，并要求至少命中 MIN_HEADER_HITS 列——只靠「型号」二字会误判说明表。
const MIN_HEADER_HITS = 3;

function locateTable(rowsList) {
  let best = null;
  rowsList.forEach((rows) => {
    if (!rows || !rows.length) return;
    const limit = Math.min(rows.length, 12);
    for (let i = 0; i < limit; i++) {
      const idx = buildHeaderIndex(rows[i]);
      if (!('model' in idx)) continue;
      const score = Object.keys(idx).length;
      if (score < MIN_HEADER_HITS) continue;
      if (!best || score > best.score) best = { rows, headerRow: i, idx, score };
    }
  });
  return best;
}

function workbookToTables(wb) {
  return wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    if (!ws) return [];
    try {
      return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    } catch (e) {
      return [];
    }
  });
}

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  // 🚨 类别名 → id 只认「当前有效类别」：云端 categoryMeta（含管理员新增的自定义类别）
  //    − 已删除（云端 deleted ∪ 本地 catDeletedLocal，与首页/管理页同口径）。
  //    以前只查内置常量，两个后果：① 自定义类别永远映射不上，Excel 类别名被原文存成
  //    categoryId（脏数据）；② 已删除的类别照样映射成 id，但首页不显示 → 导入的
  //    商品全部落「未分类」桶（用户实测：「上传的产品没有分配到对应类别里去」）。
  //    v1.1.6 修：本地已删记录必须**先集齐再建表**——以前云端 items 在本地记录读取前
  //    就灌进了 map，本地已删只能过滤常量层（常量清空后彻底失效），云端已删类别会被
  //    重新映射出来。现在云端 ∪ 本地并集对两层一视同仁。
  async loadCatMap() {
    const map = {};
    const del = {};
    let cloudItems = [];
    try {
      const res = await callFunction('categoryMeta', { action: 'get' });
      const deleted = (res && Array.isArray(res.deleted)) ? res.deleted.filter(Boolean) : [];
      deleted.forEach(function (d) { if (d) del[d] = 1; });
      cloudItems = (res && res.items) ? res.items : [];
    } catch (e) { /* 云端不可用时仍有本地兜底 */ }
    try {
      const local = wx.getStorageSync('catDeletedLocal') || [];
      if (Array.isArray(local)) local.forEach(function (d) { if (d) del[d] = 1; });
    } catch (e2) {}
    cloudItems.forEach(function (m) {
      if (m && m.id && m.name && !del[m.id]) map[m.name] = m.id;
    });
    // 内置常量最后灌入：同名云端自定义类别不顶掉（v1.1.6 起常量为空，这层是未来的兜底位）
    CATEGORIES.forEach(function (c) { if (c.name && !del[c.id]) map[c.name] = c.id; });
    this._catMap = map;
    return map;
  },

  // 类别名 → id。查不到一律返回 ''（上层标 catWarn 提示），
  // 🚨 绝不把「类别名原文」当 id 返回——那正是早期失败导入留下的脏数据来源。
  catNameToId(name) {
    const n = String(name || '').trim();
    if (!n) return '';
    const map = this._catMap || {};
    return map[n] || '';
  },

  data: {
    isAdmin: false,
    isReal: true, // 是否真机微信：chooseMessageFile 仅真机 / PC 微信可用
    libError: false, // 解析库缺失：页面仍要能正常渲染并说明原因，不能白屏
    step: 'idle', // idle | preview | done
    fileName: '',
    rawCount: 0,
    validCount: 0,
    conflictCount: 0,
    catWarnCount: 0,   // 类别名映射不到有效类别的行数（这些行进「未分类」桶）
    catWarnNames: [],  // 映射不到的类别名（去重，供预览区提示）
    sampleCount: 0, // 疑似模版示例数据行数
    skippedTop: 0, // 表头之前被忽略的说明行数
    rows: [],
    conflicts: [],
    mode: 'add', // add | overwrite
    summary: null,
    warnings: [],
    parsing: false,
    // 粘贴录入（开发者工具里唯一能跑通的导入方式）
    pasteMode: false,
    pasteText: '',
    // 缩略图回填（genThumbs 接力）：导入完成后可一键生成，进度实时显示
    genBusy: false,
    genTotal: 0,   // 待处理总数（仅作初始提示，以 finished 为准）
    genCount: 0,   // 已处理数（done + failed 累计）
    genDone: 0,    // 成功生成数
    genFailed: 0,  // 失败/复用数
    genFinished: false
  },

  onShow() {
    // 真机判断：chooseMessageFile 仅在真机微信 / PC 微信可用
    let isReal = true;
    try { isReal = wx.getSystemInfoSync().platform !== 'devtools'; } catch (e) {}
    this.setData({ isReal, libError: !XLSX, isAdmin: isAdmin() });
  },

  // ---------- 选文件 ----------
  // mode 'chat'：从微信会话选（按扩展名过滤，仅真机 / PC 微信）
  // mode 'local'：不限类型，PC 微信下弹的是电脑的文件目录，可直接选本机 xlsx
  pickFile(mode) {
    if (!this.data.isAdmin) return;
    if (!XLSX) {
      wx.showModal({
        title: '解析库未加载',
        content: '表格解析库缺失，暂时无法导入。请联系开发同学确认代码里包含 pages/admin/vendor/xlsx.full.min.js。',
        showCancel: false
      });
      return;
    }
    const opts = {
      count: 1,
      success: (res) => {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) return;
        this.parseFile(f.path, f.name);
      },
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('cancel') < 0) {
          wx.showToast({ title: '未选择文件', icon: 'none' });
        }
      }
    };
    if (mode === 'local') {
      // type:'all' 才能覆盖 PC 微信「从电脑选择文件」的入口
      opts.type = 'all';
    } else {
      opts.type = 'file';
      // 扩展名一律不带点：带点在 PC 微信下会静默不响应
      opts.extension = ['xlsx', 'xls'];
    }
    wx.chooseMessageFile(opts);
  },

  chooseFile() { this.pickFile('chat'); },
  chooseLocalFile() { this.pickFile('local'); },

  // ---------- 下载模版 ----------
  // 用已经引入的 SheetJS 在前端动态生成《产品上传模版》，列头与解析器 HEADER_MAP 完全同步，
  // 避免「模版和解析逻辑不一致」的坑。PC 微信直接存盘，真机 / 其它环境用文档预览打开（可转发保存）。
  downloadTemplate() {
    if (!this.data.isAdmin) return;
    if (!XLSX) {
      wx.showModal({
        title: '解析库未加载',
        content: '表格解析库缺失，暂时无法生成模版。请联系开发同学确认代码里包含 pages/admin/vendor/xlsx.full.min.js。',
        showCancel: false
      });
      return;
    }
    wx.showLoading({ title: '生成模版…' });
    try {
      const wb = this.buildTemplateWorkbook();
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fs = wx.getFileSystemManager();
      const filePath = wx.env.USER_DATA_PATH + '/产品上传模版.xlsx';
      fs.writeFile({
        filePath,
        data: buf,
        success: () => this.saveOrOpenTemplate(filePath),
        fail: () => {
          wx.hideLoading();
          wx.showToast({ title: '生成失败，请重试', icon: 'none' });
        }
      });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
    }
  },

  saveOrOpenTemplate(filePath) {
    wx.hideLoading();
    const openDoc = () => {
      wx.openDocument({
        filePath,
        fileType: 'xlsx',
        showMenu: true,
        success: () => {},
        fail: () => wx.showToast({ title: '打开失败，请换真机 / PC 微信重试', icon: 'none' })
      });
    };
    // PC 微信：直接弹出系统保存框，体验最佳；其它环境用文档预览（右上角可转发 / 另存）
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({
        filePath,
        success: () => wx.showToast({ title: '模版已保存到本地', icon: 'success' }),
        fail: () => openDoc()
      });
    } else {
      openDoc();
    }
  },

  buildTemplateWorkbook() {
    // 模版表头基于 HEADER_MAP，但不展示已废弃的「规格」列（统一用「单位」）
    const headers = Object.keys(HEADER_MAP).filter(function (h) { return h !== '规格'; });
    const demoCat = (CATEGORIES[0] && CATEGORIES[0].name) || '网关';
    const aoa = [
      ['产品上传模版（按第 2 行表头填写；上传前请删除下方示例行）'],
      headers,
      ['示例品牌', demoCat, 'MODEL-DEMO-001', '企业级路由器，支持千兆接入', '端口：8；速率：千兆', '台', 1580, 1280, 1180, 100, '']
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = headers.map(() => ({ wch: 16 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '产品上传模版');
    return wb;
  },

  parseFile(path, name) {
    this.setData({ parsing: true, fileName: name });
    const fs = wx.getFileSystemManager();
    fs.readFile({
      filePath: path,
      success: (r) => {
        let located = null;
        try {
          const wb = XLSX.read(r.data, { type: 'array' });
          located = locateTable(workbookToTables(wb));
        } catch (e) {
          this.setData({ parsing: false });
          wx.showToast({ title: '解析失败，请检查文件', icon: 'none' });
          return;
        }
        if (!located) {
          this.setData({ parsing: false });
          wx.showToast({ title: '未找到产品表，请使用《产品上传模版》', icon: 'none' });
          return;
        }
        this.buildPreview(located, name);
      },
      fail: () => {
        this.setData({ parsing: false });
        wx.showToast({ title: '读取文件失败', icon: 'none' });
      }
    });
  },

  // ---------- 粘贴录入 ----------
  openPaste() {
    if (!XLSX) {
      wx.showToast({ title: '解析库未加载', icon: 'none' });
      return;
    }
    this.setData({ pasteMode: true });
  },

  closePaste() {
    this.setData({ pasteMode: false, pasteText: '' });
  },

  onPasteInput(e) {
    this.setData({ pasteText: e.detail.value });
  },

  confirmPaste() {
    const text = (this.data.pasteText || '').trim();
    if (!text) {
      wx.showToast({ title: '请先粘贴表格数据', icon: 'none' });
      return;
    }
    const located = locateTable([textToMatrix(text)]);
    if (!located) {
      wx.showToast({ title: '未找到表头，请连同表头一起复制', icon: 'none' });
      return;
    }
    this.setData({ parsing: true });
    this.buildPreview(located, '粘贴的数据');
  },

  // 定位到的表 → 预览数据
  async buildPreview(located, fileName) {
    const parsed = await this.mapTable(located);
    if (parsed.errMsg) {
      this.setData({ parsing: false });
      wx.showToast({ title: parsed.errMsg, icon: 'none' });
      return;
    }
    this.setData({
      parsing: false,
      pasteMode: false,
      pasteText: '',
      fileName: fileName || this.data.fileName,
      step: 'preview',
      ...parsed
    });
  },

  async mapTable(located) {
    const empty = {
      rawCount: 0, validCount: 0, conflictCount: 0, catWarnCount: 0, catWarnNames: [],
      sampleCount: 0, skippedTop: 0, rows: [], conflicts: []
    };
    // 🚨 先拉「有效类别名 → id」映射（云端 ∪ 内置 − 已删）：类别映射的唯一依据。
    //    以前直接用内置常量查，自定义类别映射不上、已删类别照样映射 → 导入商品落未分类桶。
    await this.loadCatMap();
    const matrix = located.rows;
    const idx = located.idx;
    const start = located.headerRow + 1;
    if (matrix.length <= start) {
      return Object.assign({}, empty, { errMsg: '表格里没有数据行' });
    }

    let existing = [];
    try { existing = await getProducts(); } catch (e) { existing = []; }
    const existKeys = {};
    existing.forEach((p) => { if (p.categoryId && p.model) existKeys[p.categoryId + '|' + p.model] = true; });

    const rows = [];
    const conflictSet = {};
    const catWarnNames = {};   // 映射不到有效类别的类别名（去重）→ 预览区汇总提示
    let rawCount = 0;
    let sampleCount = 0;

    for (let r = start; r < matrix.length; r++) {
      const line = matrix[r];
      const model = String(line[idx.model] || '').trim();
      if (!model) continue; // 空行跳过
      rawCount++;
      const brand = String(line[idx.brand] || '').trim();
      if (SAMPLE_BRAND.test(brand)) sampleCount++;
      const categoryName = String(line[idx.categoryName] || '').trim();
      // 🚨 映射不到有效类别 → 落「未分类」桶（UNCAT_ID），绝不给空串：
      //    云端 importProducts 对空 categoryId 是**整行跳过**（v1.5.45 前实测：类别没建时
      //    13 行全丢、完成页却仍弹「导入完成」）。保留 categoryName 原文，之后可在商品
      //    编辑里归回真类别，或建好类别后用「覆盖」模式重导（云端按型号命中会校正 categoryId）。
      const catMapped = this.catNameToId(categoryName);
      const categoryId = catMapped || (categoryName ? UNCAT_ID : '');
      const product = {
        brand,
        categoryId,
        categoryName,
        model,
        summary: String(line[idx.summary] || '').trim(),   // 参数列：卡片显示一行参数
        params: parseParams(line[idx.paramsRaw]),          // 详细参数列：详情页用
        unit: String(line[idx.unitRaw] || '').trim(),
        retailPrice: toNum(line[idx.retailPrice]),
        wholesalePrice: toNum(line[idx.wholesalePrice]),
        dealerPrice: toNum(line[idx.dealerPrice]),
        stock: toNum(line[idx.stock]),
        images: String(line[idx.imagesRaw] || '').trim() ? [String(line[idx.imagesRaw]).trim()] : []
      };
      // 价格校验提示：零售 ≥ 成本 ≥ 经销商。
      // ⚠️ 只比「两边都填了」的组合：空档位是「不设这一档」，拿它参与比较
      //    （'' 会被隐式转成 0）会让每一行都误报价格倒挂。
      const hasP = (v) => v !== '' && v !== null && v !== undefined;
      const rp = product.retailPrice, wp = product.wholesalePrice, dp = product.dealerPrice;
      if ((hasP(rp) && hasP(wp) && rp < wp) || (hasP(wp) && hasP(dp) && wp < dp) || (hasP(rp) && hasP(dp) && rp < dp)) {
        product.priceWarn = true;
      }
      // 🚨 类别名映射不到「当前有效类别」（未新增 / 已删除）→ 标记 + 记名。
      //    这些行照样导入，categoryId=UNCAT_ID 进「未分类」桶（不丢货，可再编辑归类）。
      if (categoryName && !catMapped) { product.catWarn = true; catWarnNames[categoryName] = 1; }
      const key = categoryId + '|' + model;
      if (existKeys[key]) conflictSet[key] = categoryName + ' · ' + model;
      rows.push(product);
    }

    if (!rows.length) {
      return Object.assign({}, empty, { errMsg: '未解析到有效产品：「型号」列不能为空' });
    }

    const conflicts = Object.keys(conflictSet).map((k) => conflictSet[k]);
    return {
      rawCount,
      validCount: rows.length,
      conflictCount: conflicts.length,
      catWarnCount: rows.filter((p) => p.catWarn).length,
      catWarnNames: Object.keys(catWarnNames),
      sampleCount,
      skippedTop: located.headerRow,
      rows,
      conflicts
    };
  },

  onModeChange(e) {
    this.setData({ mode: e.currentTarget.dataset.mode });
  },

  resetFile() {
    this.setData({
      step: 'idle', fileName: '', rawCount: 0, validCount: 0,
      conflictCount: 0, catWarnCount: 0, catWarnNames: [],
      sampleCount: 0, skippedTop: 0,
      rows: [], conflicts: [], summary: null, warnings: [], mode: 'add'
    });
  },

  // 预热：先发一个轻量请求把云函数容器拉起来（冷启动可能超 3s 被客户端掐断，忽略其返回）。
  // 之后真正的导入在「热」容器上跑，单 chunk 通常 < 1s，稳在 callFunction 3s 上限内。
  async warmupImport() {
    try {
      await importProducts({ mode: this.data.mode, products: [] });
    } catch (e) { /* 冷启动超时等，忽略 */ }
  },

  // 单 chunk 导入：wx.cloud.callFunction 客户端有 3s 硬上限，云函数冷启动首调常被掐断。
  // 传输层失败最多重试 3 次；服务端按 model 去重，重试安全幂等（不会重复落库）。
  async importChunk(mode, chunk) {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let res = null;
      try {
        res = await importProducts({ mode, products: chunk });
      } catch (e) {
        lastErr = e;
        if (attempt < 3) { await new Promise((r) => setTimeout(r, 400)); continue; }
        throw e;
      }
      if (res && res.success) return res;
      // 服务端业务失败（无权限 / 无数据等）：直接抛出，不重试
      throw new Error((res && res.errMsg) || '导入失败');
    }
    throw lastErr || new Error('导入失败');
  },

  async startImport() {
    if (!this.data.rows.length) return;
    const { mode, conflictCount, rows, catWarnCount, catWarnNames } = this.data;

    // 覆盖模式遇重复 → 二次确认
    if (mode === 'overwrite' && conflictCount > 0) {
      const ok = await new Promise((resolve) => {
        wx.showModal({
          title: '覆盖确认',
          content: '有 ' + conflictCount + ' 个产品与现有「类别+型号」重复，覆盖将更新这些产品的全部信息，是否继续？',
          confirmText: '覆盖',
          cancelText: '取消',
          success: (r) => resolve(!!r.confirm)
        });
      });
      if (!ok) return;
    }

    // 类别映射警告：这些行的「产品类别」在当前有效类别里不存在（未新增 / 已删除），
    // 仍可导入，但会进「未分类」桶（不丢货，导入后可在商品编辑里改类别）。
    if (catWarnCount > 0) {
      const names = (catWarnNames || []).slice(0, 5).join('、') + ((catWarnNames || []).length > 5 ? ' 等' : '');
      const ok = await new Promise((resolve) => {
        wx.showModal({
          title: '类别待确认',
          content: '有 ' + catWarnCount + ' 行的类别（' + names + '）不在当前类别列表里，导入后会进「未分类」桶。\n\n建议先去「商品管理 → 类别管理」新增这些类别再导入；也可以先导入，之后在商品编辑里逐个改类别。',
          confirmText: '继续导入',
          cancelText: '取消',
          success: (r) => resolve(!!r.confirm)
        });
      });
      if (!ok) return;
    }

    const CHUNK = 60;
    const TOTAL = rows.length;
    let added = 0, updated = 0, skipped = 0;
    const warnings = [];
    let doneCount = 0;

    wx.showLoading({ title: '导入中 0/' + TOTAL });
    try {
      await this.warmupImport();
      for (let i = 0; i < TOTAL; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const r = await this.importChunk(mode, chunk);
        added += r.added || 0;
        updated += r.updated || 0;
        skipped += r.skipped || 0;
        if (r.warnings && r.warnings.length) r.warnings.forEach((w) => warnings.push(w));
        doneCount += chunk.length;
        wx.showLoading({ title: '导入中 ' + doneCount + '/' + TOTAL });
      }
      this.setData({
        step: 'done',
        summary: { added: added, updated: updated, skipped: skipped },
        warnings: warnings
      });
      // 🚨 0 行入库时绝不能只弹「导入完成」（v1.5.45 前 13 行全跳过仍弹成功，管理员误以为已入库）。
      if (added + updated === 0) {
        wx.showModal({
          title: '没有商品入库',
          content: '新增 0、更新 0、跳过 ' + skipped + '。'
            + (skipped > 0 ? '跳过原因见下方列表（增加模式下同型号已存在会被跳过）。' : ''),
          showCancel: false
        });
      } else {
        wx.showToast({ title: '导入完成', icon: 'success' });
      }
    } catch (e) {
      const msg = (e && e.message) || (e && e.errMsg) || '导入失败';
      wx.showModal({
        title: '导入未完成',
        content: '已导入 ' + doneCount + '/' + TOTAL + '。剩余失败：' + msg + '。\n已导入的会保留（按型号去重，不会重复），稍后可继续用「覆盖」模式补导剩余。',
        showCancel: false
      });
    } finally {
      wx.hideLoading();
    }
  },

  // 缩略图回填：循环调用 genThumbs（可续跑、限时批处理），直到全部完成。
  // 单次调用内部受 ~2.5s 预算约束不撞 3s 超时；这里外层循环把进度推进到 finished。
  async startGenThumbs() {
    if (this.data.genBusy) return;
    this.setData({ genBusy: true, genCount: 0, genDone: 0, genFailed: 0, genFinished: false });
    let cursor = '';
    let total = 0;
    let guard = 0;
    try {
      while (true) {
        if (guard++ > 200) break; // 极端兜底，防止前端死循环
        const res = await callFunction('genThumbs', { cursor: cursor });
        if (!res || res.success === false) throw new Error((res && res.errMsg) || '生成缩略图失败');
        cursor = res.cursor || '';
        total = res.remaining != null ? res.remaining : total;
        this.setData({
          genCount: this.data.genCount + (res.processed || 0),
          genDone: this.data.genDone + (res.done || 0),
          genFailed: this.data.genFailed + (res.failed || 0),
          genTotal: total
        });
        if (res.finished) {
          this.setData({ genFinished: true });
          break;
        }
        // 让出主线程，避免连发把界面卡死
        await new Promise((r) => setTimeout(r, 30));
      }
      wx.showToast({ title: this.data.genFinished ? '缩略图已生成' : '已处理（可继续）', icon: 'none' });
    } catch (e) {
      wx.showModal({
        title: '缩略图生成中断',
        content: String((e && e.message) || e) + '\n已处理的会保留，可再次点击继续。',
        showCancel: false
      });
    } finally {
      this.setData({ genBusy: false });
    }
  }
}));
