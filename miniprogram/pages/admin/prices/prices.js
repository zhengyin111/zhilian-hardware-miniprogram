const { themed } = require('../../../utils/theme');
// pages/admin/prices/prices.js
// 管理员「价格维护」：按型号批量改零售价 / 成本价 / 经销商价。
//
// 设计取舍（为什么不做「表格式逐行编辑」）：
//   1900+ 款商品在手机上逐行点开改价，改 50 个就要点上百次，实际不可能维护。
//   真正的维护动作发生在电脑上（Excel 里批量算好），所以这里的正解是
//   「导出当前价格表 → 在电脑上改 → 传回来 → 预览确认 → 批量写入」的闭环。
//
// 三条安全线：
//   ① 空单元格 = 不改这一档（不是改成 0），避免少填一列把成本价清零；
//   ② 提交前必须预览 + 二次确认，型号对不上的单独列出、绝不猜；
//   ③ 写入结果逐条回读校验（云端做），失败明细原样摊给用户。
const { isAdmin } = require('../../../utils/auth');
const { callFunction } = require('../../../utils/cloud');
const { getRealProducts, invalidateProducts } = require('../../../services/product');

let XLSX = null;
try {
  XLSX = require('../vendor/xlsx.full.min.js');
} catch (e) {
  XLSX = null;
  console.error('[prices] xlsx 解析库加载失败，请检查 pages/admin/vendor/xlsx.full.min.js', e);
}

// 🚨 每片 80 行：云函数实际 timeout 只有 3 秒（config.json 的 60 不会自动生效，
//    本项目踩过），80 行 = 2 次型号查询 + 80 次写（15 并发）+ 2 次回读，稳在 2 秒内。
//    1900 款全量改价 ≈ 24 次调用，页面内顺序跑，用户只需等一次。
const BATCH = 80;
const PREVIEW_LIMIT = 120;      // 预览明细最多渲染条数（setData 体积控制）

const PRICE_COLS = [
  { key: 'retailPrice', label: '零售价', short: '零售' },
  { key: 'wholesalePrice', label: '成本价', short: '成本' },
  { key: 'dealerPrice', label: '经销商价', short: '经销' }
];

// 表头别名：不同人做的表格叫法不一样，这里尽量都认
const HEAD_ALIAS = {
  model: ['型号', '产品型号', '商品型号', '规格型号', 'model', '型号model', '产品型号model'],
  retailPrice: ['零售价', '零售价格', '零售', '售价', '销售价', '门市价'],
  wholesalePrice: ['成本价', '成本价格', '成本', '进货价', '底价'],
  dealerPrice: ['经销商价', '经销价', '经销商价格', '经销商', '批发价', '渠道价', '工程价'],
  // v1.5.153：参数列（卡片显示的一行参数），空 = 不改
  summary: ['参数', '产品参数', '规格参数', '产品描述', '描述', '参数说明']
};

function normKey(s) {
  return String(s == null ? '' : s).replace(/[\s\u3000（）()：:]/g, '').toLowerCase();
}

function normModel(v) {
  return String(v == null ? '' : v).replace(/[\s\u3000]+/g, '').toUpperCase();
}

// 价格单元格 → 数字。空 → null（不改）；非法 → NaN（上层拦下来）
function parsePrice(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim();
  if (!s || s === '-' || s === '—' || s === '/') return null;
  s = s.replace(/[¥￥,，\s]/g, '');
  if (!s) return null;
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Number(s);
  return isFinite(n) ? n : NaN;
}

function fmtMoney(n) {
  const v = Number(n) || 0;
  return v.toFixed(2).replace(/\.00$/, '');
}

// 粘贴文本 → 二维数组：优先按制表符（Excel 复制），退化为逗号 CSV
function textToMatrix(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').filter(function (l) { return l.trim() !== ''; });
  const useTab = lines.some(function (l) { return l.indexOf('\t') >= 0; });
  return lines.map(function (l) {
    if (useTab) return l.split('\t');
    // CSV：极简解析，支持双引号包裹
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (ch === '"') {
        if (quoted && l[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
      } else if (ch === ',' && !quoted) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  });
}

// 在矩阵里找表头行（命中列名最多的那行），返回 { headerIndex, map }
function locateHeader(matrix) {
  let best = null;
  for (let r = 0; r < Math.min(matrix.length, 8); r++) {
    const row = matrix[r] || [];
    const map = {};
    row.forEach(function (cell, ci) {
      const k = normKey(cell);
      if (!k) return;
      Object.keys(HEAD_ALIAS).forEach(function (field) {
        if (map[field] !== undefined) return;
        if (HEAD_ALIAS[field].some(function (a) { return normKey(a) === k; })) map[field] = ci;
      });
    });
    const score = Object.keys(map).length;
    if (map.model !== undefined && (!best || score > best.score)) best = { headerIndex: r, map: map, score: score };
  }
  return best;
}

function workbookToMatrix(wb) {
  const out = [];
  (wb.SheetNames || []).forEach(function (name) {
    const ws = wb.Sheets[name];
    if (!ws) return;
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
    if (rows && rows.length) out.push(rows);
  });
  // 多 sheet：取「行数最多」的那张（价格表通常第一个，但说明页/封面页也存在）
  out.sort(function (a, b) { return b.length - a.length; });
  return out[0] || [];
}

Page(themed({
  data: {
    isAdmin: false,
    libError: false,

    step: 'idle',            // idle | preview | done
    parsing: false,
    fileName: '',
    pasteMode: false,
    pasteText: '',

    idxLoading: false,
    idxError: '',
    idxTotal: 0,

    previewList: [],
    previewMore: 0,
    notFound: [],
    invalid: [],
    dupModels: [],

    stat: { total: 0, ok: 0, changed: 0, notFound: 0, invalid: 0, loose: 0 },
    submitting: false,
    progressText: '',
    result: null
  },

  onLoad() {
    const ok = isAdmin();
    this.setData({ isAdmin: ok, libError: !XLSX });
    if (!ok) return;
    this.loadIndex();
  },

  onShow() {
    // 上次若停在结果页、且离开时商品库可能变了（比如刚在商品管理里删了款），回到本页刷新索引
    if (this.data.isAdmin && this.data.step === 'idle' && !this._idx) this.loadIndex();
  },

  // ---------- 商品价格索引（预览匹配 + 导出价格表都靠它） ----------
  async loadIndex(force) {
    if (this.data.idxLoading) return;
    this.setData({ idxLoading: true, idxError: '' });
    try {
      // 🚨 必须 force:true：磁盘瘦身缓存**不含成本价/经销商价**（那是按身份下发的），
      //    命中磁盘缓存时读到的「旧价」会全变 0，预览就成了假数据。
      //    价格维护页不常进，多等 1~2 秒换准确性值得。
      const res = await getRealProducts({ force: true });
      const list = (res && res.list) || [];
      const exact = {};
      const loose = {};
      list.forEach(function (p) {
        const m = String(p.model || '');
        if (!m) return;
        if (!exact[m]) exact[m] = p;
        const k = normModel(m);
        if (!loose[k]) loose[k] = p;
      });
      this._idx = { exact: exact, loose: loose };
      this._products = list;
      this.setData({ idxTotal: list.length });
      if (!list.length) {
        this.setData({ idxError: ((res && res.source === 'error') ? '商品库读取失败，请下拉/点重试。' : '商品库暂无商品。') });
      }
    } catch (e) {
      this._idx = null;
      this.setData({ idxError: '商品库读取失败，请点重试。' });
    } finally {
      this.setData({ idxLoading: false });
    }
  },

  retryIndex() { this.loadIndex(true); },

  // ---------- 入口 1：导出当前价格表（维护动线的主路径） ----------
  exportPrices() {
    if (!XLSX) return wx.showToast({ title: '表格库未加载', icon: 'none' });
    if (!this._products || !this._products.length) {
      return wx.showModal({ title: '还没有商品数据', content: '商品库为空或读取失败，先点「重试读取」。', showCancel: false });
    }
    wx.showLoading({ title: '生成价格表…' });
    try {
      const header = ['型号', '品牌', '产品类别', '参数', '零售价', '成本价', '经销商价', '库存'];
      const aoa = [header];
      this._products.forEach(function (p) {
        aoa.push([
          p.model || '',
          p.brand || '',
          p.categoryName || '',
          p.summary || '',
          Number(p.retailPrice) || 0,
          Number(p.wholesalePrice) || 0,
          Number(p.dealerPrice) || 0,
          Number(p.stock) || 0
        ]);
      });
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = header.map(function (h) { return { wch: h === '型号' ? 22 : (h === '参数' ? 40 : 12) }; });
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '价格表');
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fp = wx.env.USER_DATA_PATH + '/商品价格表.xlsx';
      // eslint-disable-next-line no-undef
      wx.getFileSystemManager().writeFile({
        filePath: fp,
        data: buf,
        success: () => this.saveOrOpen(fp, '商品价格表.xlsx'),
        fail: () => { wx.hideLoading(); wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
      });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
    }
  },

  saveOrOpen(filePath) {
    wx.hideLoading();
    const openDoc = () => {
      wx.openDocument({
        filePath: filePath,
        fileType: 'xlsx',
        showMenu: true,
        success: () => {},
        fail: () => wx.showToast({ title: '打开失败，请用真机 / PC 微信重试', icon: 'none' })
      });
    };
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({
        filePath: filePath,
        success: () => wx.showToast({ title: '已保存到本地', icon: 'success' }),
        fail: () => openDoc()
      });
    } else {
      openDoc();
    }
  },

  // ---------- 入口 2：选择文件 ----------
  chooseFile() { this.pickFile('chat'); },
  chooseLocalFile() { this.pickFile('local'); },

  pickFile(mode) {
    if (!XLSX) return wx.showToast({ title: '表格解析库未加载', icon: 'none' });
    const self = this;
    const opts = { count: 1 };
    if (mode === 'local') {
      // PC 微信「从电脑选择文件」只有 type:'all' 才会弹
      opts.type = 'all';
    } else {
      opts.type = 'file';
      // 扩展名不带点：带点在 PC 微信下会静默不响应
      opts.extension = ['xlsx', 'xls', 'csv'];
    }
    wx.chooseMessageFile(Object.assign(opts, {
      success: function (r) {
        const f = (r.tempFiles || [])[0];
        if (f) self.parseFile(f.path, f.name);
      },
      fail: function (err) {
        // 开发者工具里 chooseMessageFile 不可用：给出明确替代路径，不静默失败
        const msg = String((err && err.errMsg) || '');
        if (msg.indexOf('not supported') >= 0 || msg.indexOf('cancel') < 0) {
          wx.showModal({
            title: '这里选不了文件',
            content: '开发者工具不支持微信文件选择。请改用「粘贴表格数据」，或在真机 / PC 微信里操作。',
            showCancel: false
          });
        }
      }
    }));
  },

  parseFile(path, name) {
    const isCsv = /\.csv$/i.test(String(name || ''));
    this.setData({ parsing: true, fileName: name || '价格表' });
    const self = this;
    wx.getFileSystemManager().readFile({
      filePath: path,
      encoding: isCsv ? 'utf8' : undefined,
      success: function (r) {
        let matrix = null;
        try {
          if (isCsv) {
            matrix = textToMatrix(r.data);
          } else {
            const wb = XLSX.read(r.data, { type: 'array' });
            matrix = workbookToMatrix(wb);
          }
        } catch (e) {
          matrix = null;
        }
        self.setData({ parsing: false });
        if (!matrix || !matrix.length) {
          wx.showModal({
            title: '解析失败',
            content: '文件里没读到有效表格。请确认是 .xlsx / .xls / .csv，且第一张表里有「型号」列。',
            showCancel: false
          });
          return;
        }
        self.applyMatrix(matrix, name);
      },
      fail: function () {
        self.setData({ parsing: false });
        wx.showToast({ title: '读取文件失败', icon: 'none' });
      }
    });
  },

  // ---------- 入口 3：粘贴表格 ----------
  openPaste() { this.setData({ pasteMode: true }); },
  closePaste() { this.setData({ pasteMode: false }); },
  onPasteInput(e) { this.setData({ pasteText: e.detail.value }); },

  confirmPaste() {
    const text = String(this.data.pasteText || '').trim();
    if (!text) return wx.showToast({ title: '先粘贴内容', icon: 'none' });
    const matrix = textToMatrix(text);
    this.setData({ pasteMode: false, fileName: '粘贴数据' });
    this.applyMatrix(matrix, '粘贴数据');
  },

  // ---------- 矩阵 → 行 → 与商品库匹配 ----------
  applyMatrix(matrix, fileName) {
    if (!this._idx) return wx.showModal({ title: '还在读商品库', content: '商品数据没准备好，等 1~2 秒再试。', showCancel: false });

    const located = locateHeader(matrix);
    let headerIndex = -1;
    let map = { model: 0, retailPrice: 1, wholesalePrice: 2, dealerPrice: 3 };

    if (located) {
      headerIndex = located.headerIndex;
      map = located.map;
    } else {
      // 没有表头：默认按「型号 / 零售价 / 成本价 / 经销商价」顺序
      wx.showToast({ title: '未识别到表头，按顺序解析', icon: 'none' });
    }

    const rows = [];
    const invalid = [];
    for (let r = headerIndex + 1; r < matrix.length; r++) {
      const line = matrix[r] || [];
      const model = String(line[map.model] === undefined ? '' : line[map.model]).trim();
      const allEmpty = line.every(function (c) { return String(c == null ? '' : c).trim() === ''; });
      if (allEmpty) continue;
      const item = { row: r + 1, model: model };
      let bad = '';
      if (!model) bad = '型号为空';
      PRICE_COLS.forEach(function (c) {
        if (map[c.key] === undefined) { item[c.key] = null; return; }
        const raw = line[map[c.key]];
        const v = parsePrice(raw);
        if (v !== null && isNaN(v)) { if (!bad) bad = c.label + '不是数字（' + raw + '）'; item[c.key] = null; return; }
        if (v !== null && v < 0) { if (!bad) bad = c.label + '为负数'; item[c.key] = null; return; }
        item[c.key] = v;
      });
      // 参数列：空 = 不改；非空按原文（内部空格保留，尊重用户排版）
      const summaryRaw = map.summary === undefined ? null : line[map.summary];
      const summary = (summaryRaw === null || summaryRaw === undefined || String(summaryRaw).trim() === '')
        ? null : String(summaryRaw).trim();
      item.summary = summary;
      if (!bad && item.retailPrice === null && item.wholesalePrice === null && item.dealerPrice === null && summary === null) {
        bad = '三档价格与参数全为空';
      }
      if (bad) invalid.push({ row: item.row, model: model, reason: bad });
      else rows.push(item);
    }

    if (!rows.length && !invalid.length) {
      return wx.showModal({ title: '没读到数据', content: '表里只有表头、没有数据行。', showCancel: false });
    }

    const built = this.matchRows(rows, invalid);
    this.setData({
      step: 'preview',
      fileName: fileName || this.data.fileName,
      previewList: built.previewList,
      previewMore: built.previewMore,
      notFound: built.notFound,
      invalid: built.invalid,
      dupModels: built.dupModels,
      stat: built.stat,
      result: null
    });
    this._submitRows = built.submitRows;   // 只含「能匹配 + 确实有变化」的行
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  matchRows(rows, invalidRows) {
    const idx = this._idx;
    const previewList = [];
    const notFound = [];
    const dupSeen = {};
    const dupModels = [];
    const submitMap = {};    // normModel -> 提交行（重复型号后行覆盖前行）
    const changedKeys = {};  // normModel 去重后的「有变化」款数
    let ok = 0;
    let loose = 0;

    rows.forEach((r) => {
      if (dupSeen[r.model]) dupModels.push(r.model);
      dupSeen[r.model] = true;

      let p = idx.exact[r.model];
      let hitType = 'exact';
      if (!p) { p = idx.loose[normModel(r.model)]; hitType = p ? 'loose' : ''; }
      if (!p) { notFound.push({ row: r.row, model: r.model }); return; }
      if (hitType === 'loose') loose++;

      const changes = [];
      let dirty = false;
      PRICE_COLS.forEach((c) => {
        const to = r[c.key];
        if (to === null) return;                     // 空 = 不改这一档
        const from = Number(p[c.key]) || 0;
        const same = Math.abs(from - to) < 0.001;
        if (!same) dirty = true;
        changes.push({ label: c.label, short: c.short, from: fmtMoney(from), to: fmtMoney(to), same: same });
      });

      // 参数变化项：只用于预览展示，长文本截断避免撑爆预览列表（提交仍用完整值）
      if (r.summary !== null && r.summary !== undefined) {
        const from = String(p.summary || '');
        const to = r.summary;
        const same = from === to;
        if (!same) dirty = true;
        const clip = (v) => v.length > 40 ? v.slice(0, 40) + '…' : v;
        changes.push({ label: '参数', short: '参数', from: clip(from), to: clip(to), same: same });
      }

      ok++;
      // 只提交「真的有变化」的行：价格没动的行白写一次库没意义，还会让审计日志里全是噪声。
      // 同一型号出现多次时按归一化型号去重、后行覆盖前行（与云端 wanted[key] 同口径），
      // 否则同一款会被写两遍，最后落哪个值取决于并发顺序。
      if (dirty) {
        const k = normModel(r.model);
        changedKeys[k] = true;
        submitMap[k] = {
          __row: r.row,
          model: p.model || r.model,      // 用库里的型号上报，避免大小写/空格差异导致写不到
          retailPrice: r.retailPrice,
          wholesalePrice: r.wholesalePrice,
          dealerPrice: r.dealerPrice,
          summary: r.summary
        };
      }

      if (previewList.length < PREVIEW_LIMIT) {
        previewList.push({
          row: r.row,
          model: r.model,
          hitType: hitType,
          changes: changes,
          dirty: dirty
        });
      }
    });

    const submitRows = Object.keys(submitMap).map(function (k) { return submitMap[k]; });

    return {
      previewList: previewList,
      previewMore: Math.max(0, ok - previewList.length),
      notFound: notFound,
      invalid: invalidRows || [],
      dupModels: dupModels,
      submitRows: submitRows,
      stat: {
        total: rows.length + (invalidRows ? invalidRows.length : 0),
        ok: ok,
        changed: Object.keys(changedKeys).length,
        notFound: notFound.length,
        invalid: (invalidRows || []).length,
        loose: loose
      }
    };
  },

  // ---------- 提交 ----------
  async submit() {
    if (this.data.submitting) return;
    const list = this._submitRows || [];
    if (!list.length) {
      return wx.showModal({
        title: '没有需要写入的行',
        content: this.data.notFound.length ? '型号都与商品库对不上，先看下方「未找到的型号」。' : '所有价格与参数都和现有值一致，无需更新。',
        showCancel: false
      });
    }

    const changed = this.data.stat.changed;
    if (!changed) {
      return wx.showModal({ title: '价格与参数都没有变化', content: '提交的价格与参数都和库里现有值一致，不需要写入。', showCancel: false });
    }

    const confirm = await new Promise(function (resolve) {
      wx.showModal({
        title: '确认批量更新',
        content: '将写入 ' + changed + ' 款商品（共 ' + list.length + ' 个型号已匹配）。\n'
          + (this.data.notFound.length ? '另有 ' + this.data.notFound.length + ' 个型号在商品库中不存在，会跳过。\n' : '')
          + (this.data.invalid.length ? '还有 ' + this.data.invalid.length + ' 行数据不合法，会跳过。' : ''),
        confirmText: '确认写入',
        confirmColor: '#C0392B',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    }.bind(this));
    if (!confirm) return;

    this.setData({ submitting: true, progressText: '准备写入…' });
    const agg = { updated: 0, notFound: [], invalid: [], failed: [], mismatched: [], duplicates: [] };
    let hardError = '';

    for (let i = 0; i < list.length; i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      this.setData({ progressText: '正在写入 ' + Math.min(i + BATCH, list.length) + '/' + list.length + ' 款…' });
      let res = null;
      try {
        res = await callFunction('updatePrices', { items: chunk });
      } catch (e) {
        agg.failed.push({ row: chunk[0].__row, model: chunk[0].model, reason: '网络/云函数异常' });
        continue;
      }
      if (!res) { agg.failed.push({ row: chunk[0].__row, model: chunk[0].model, reason: '云端无响应' }); continue; }
      if (res.success === false && /无权限/.test(String(res.errMsg || ''))) { hardError = res.errMsg; break; }

      agg.updated += Number(res.updated) || 0;
      (res.notFound || []).forEach(function (x) { agg.notFound.push(x); });
      (res.invalid || []).forEach(function (x) { agg.invalid.push(x); });
      (res.failed || []).forEach(function (x) { agg.failed.push(x); });
      (res.mismatched || []).forEach(function (x) { agg.mismatched.push(x); });
      (res.duplicates || []).forEach(function (x) { agg.duplicates.push(x); });
      if (res.success === false && res.errMsg && !agg.failed.length && !agg.mismatched.length) {
        agg.failed.push({ row: chunk[0].__row, model: chunk[0].model, reason: res.errMsg });
      }
    }

    // 价格或参数变了都必须让缓存失效：首页/详情/报价单都吃 services/product 的缓存，
    // 不失效的话「后台改完价，前台还是旧价」，是最容易被当成「没保存成功」的坑。
    if (agg.updated > 0) invalidateProducts();

    this.setData({
      submitting: false,
      progressText: '',
      step: 'done',
      result: {
        updated: agg.updated,
        notFound: agg.notFound,
        invalid: agg.invalid,
        failed: agg.failed,
        mismatched: agg.mismatched,
        duplicates: agg.duplicates,
        hardError: hardError,
        ok: agg.updated > 0 && !hardError
      }
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  // ---------- 结果页操作 ----------
  backToIdle() {
    this._submitRows = null;
    this.setData({
      step: 'idle', previewList: [], notFound: [], invalid: [], dupModels: [],
      previewMore: 0, result: null, fileName: '', pasteText: '',
      stat: { total: 0, ok: 0, changed: 0, notFound: 0, invalid: 0, loose: 0 }
    });
    this.loadIndex(true);
  },

  backToPreview() { this.setData({ step: 'preview', result: null }); },

  copyText(e) {
    const t = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.text) || '');
    if (!t) return;
    wx.setClipboardData({ data: t, success: () => wx.showToast({ title: '已复制', icon: 'success' }) });
  },

  // 预览阶段复制「为什么这些行没进写入范围」
  copyPreviewProblems() {
    const lines = [];
    (this.data.notFound || []).forEach(function (x) { lines.push('型号不存在 第' + x.row + '行 ' + x.model); });
    (this.data.invalid || []).forEach(function (x) { lines.push('数据不合法 第' + x.row + '行 ' + (x.model || '（空）') + '：' + x.reason); });
    if (!lines.length) lines.push('没有异常项');
    wx.setClipboardData({ data: lines.join('\n'), success: () => wx.showToast({ title: '已复制', icon: 'success' }) });
  },

  copyProblem() {
    const r = this.data.result || {};
    const lines = [];
    (r.failed || []).forEach(function (x) { lines.push('写入失败 第' + x.row + '行 ' + x.model + '：' + x.reason); });
    (r.mismatched || []).forEach(function (x) { lines.push('校验不符 第' + x.row + '行 ' + x.model + '：' + x.reason); });
    (r.notFound || []).forEach(function (x) { lines.push('型号不存在 第' + x.row + '行 ' + x.model); });
    (r.invalid || []).forEach(function (x) { lines.push('数据不合法 第' + x.row + '行 ' + x.model + '：' + x.reason); });
    if (!lines.length) lines.push('没有异常项');
    wx.setClipboardData({ data: lines.join('\n'), success: () => wx.showToast({ title: '明细已复制', icon: 'success' }) });
  },

  onPullDownRefresh() {
    this.loadIndex(true).then(function () { wx.stopPullDownRefresh(); });
  }
}));
