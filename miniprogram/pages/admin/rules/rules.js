// pages/admin/rules/rules.js —— AI 配单规则库 / 记忆库（v1.6.135；v1.6.137 批量上传表格）
// 与知识库（检索式）不同：这里的规则每次问答都注入 system prompt，可持续增补、启停，免改代码。
const { themed } = require('../../../utils/theme');
const ai = require('../../../services/ai');
const RI = require('../../../utils/rules-import');
let XLSX = null;
try { XLSX = require('../vendor/xlsx.full.min.js'); } catch (e) { XLSX = null; }

const CATEGORIES = ['选型规则', '价格口径', '表格展示', '输出格式', '修改规则', '品类知识', '其他'];
const BATCH_PREVIEW_MAX = 8;
const BATCH_INVALID_MAX = 5;

function emptyBatch() {
  return {
    show: false, fileName: '', mode: 'skip',
    pasteOpen: false, pasteText: '',
    parsed: null, preview: [], more: 0, invalidShow: [],
    submitting: false
  };
}

Page(themed({
  data: {
    scope: 'global',
    canGlobal: false,
    canCompany: false,
    canEdit: false,
    companyName: '',
    items: [],
    loading: false,
    noAuth: false,
    categories: CATEGORIES,
    form: { show: false, id: '', title: '', content: '', category: '', priority: 50 },
    batch: emptyBatch()
  },

  onLoad(opts) {
    if (opts && opts.scope === 'company') this.setData({ scope: 'company' });
    this.load();
  },
  onShow() { this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const r = await ai.rulesList(this.data.scope);
      if (!r || !r.success) {
        wx.showToast({ title: (r && r.errMsg) || '加载规则库失败', icon: 'none' });
        this.setData({ loading: false, items: [], noAuth: true });
        return;
      }
      const canGlobal = !!r.canGlobal;
      const canCompany = !!r.canCompany;
      // v1.6.136：以服务端下发的 scope 为准（非超管请求 global 时服务端只会返回本公司规则）
      const scope = r.scope === 'company' ? 'company' : 'global';
      const canEdit = scope === 'company' ? canCompany : canGlobal;
      this.setData({
        canGlobal: canGlobal, canCompany: canCompany, companyName: r.companyName || '',
        scope: scope, canEdit: canEdit, items: r.items || [], loading: false, noAuth: false
      });
    } catch (e) {
      this.setData({ loading: false, items: [] });
      wx.showToast({ title: '加载规则库失败', icon: 'none' });
    }
  },

  switchScope(e) {
    const s = e.currentTarget.dataset.s;
    if (s === this.data.scope) return;
    // 非超管不可切到平台规则
    if (s === 'global' && !this.data.canGlobal) return;
    if (s === 'company' && !this.data.canCompany) return;
    this.setData({ scope: s }, () => this.load());
  },

  goBack() { wx.navigateBack({ delta: 1 }); },
  noop() {},

  openAdd() {
    if (!this.data.canEdit) return;
    this.setData({ form: { show: true, id: '', title: '', content: '', category: '', priority: 50 } });
  },
  openEdit(e) {
    if (!this.data.canEdit) return;
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    this.setData({ form: { show: true, id: it.id, title: it.title, content: it.content, category: it.category || '', priority: it.priority } });
  },
  closeForm() { this.setData({ 'form.show': false }); },
  onTitle(e) { this.setData({ 'form.title': e.detail.value }); },
  onContent(e) { this.setData({ 'form.content': e.detail.value }); },
  onPriority(e) { this.setData({ 'form.priority': e.detail.value }); },
  // v1.6.136：分类既可点选也可手写
  pickCat(e) { this.setData({ 'form.category': e.currentTarget.dataset.c }); },
  onCat(e) { this.setData({ 'form.category': e.detail.value }); },

  async saveRule() {
    const f = this.data.form;
    if (!f.title || !f.title.trim()) return wx.showToast({ title: '请填写规则标题', icon: 'none' });
    if (!f.content || !f.content.trim()) return wx.showToast({ title: '请填写规则内容', icon: 'none' });
    wx.showLoading({ title: '保存中…' });
    try {
      const payload = {
        id: f.id, title: f.title.trim(), content: f.content.trim(),
        category: String(f.category || '').trim().slice(0, 12) || '其他',
        // v1.6.138：优先级收窄 0~100（超过 100 按 100 算）
        priority: Math.max(0, Math.min(100, Math.round(Number(f.priority)) || 50)),
        scope: this.data.scope
      };
      const r = f.id ? await ai.rulesUpdate(payload) : await ai.rulesAdd(payload);
      wx.hideLoading();
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '保存失败', icon: 'none' });
      // v1.8.70：保存后若与已有规则疑似冲突 → 明确提示（不阻断；管理员可到「冲突复审」处理）
      if (r && r.conflicts && r.conflicts.length) {
        const _cf = r.conflicts[0];
        wx.showModal({
          title: '已保存，但与已有规则疑似冲突',
          content: '与「' + String(_cf.title || '') + '」' + String(_cf.detail || '') + '。\n可到「AI 成长中心 → 冲突复审」停用/保留其一；配单时按优先级高的先执行。',
          showCancel: false, confirmText: '知道了'
        });
      } else {
        wx.showToast({ title: '已保存，配单时自动生效', icon: 'none' });
      }
      this.setData({ 'form.show': false });
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '保存失败', icon: 'none' });
    }
  },

  async toggleRule(e) {
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    try {
      const r = await ai.rulesToggle(id, !it.enabled);
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '操作失败', icon: 'none' });
      this.load();
    } catch (err) { wx.showToast({ title: '操作失败', icon: 'none' }); }
  },

  removeRule(e) {
    const id = e.currentTarget.dataset.id;
    const that = this;
    wx.showModal({
      title: '删除规则',
      content: '删除后 AI 将不再遵守这条规则，确定删除吗？',
      success: async function (res) {
        if (!res.confirm) return;
        try {
          const r = await ai.rulesRemove(id);
          if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '删除失败', icon: 'none' });
          wx.showToast({ title: '已删除', icon: 'none' });
          that.load();
        } catch (err) { wx.showToast({ title: '删除失败', icon: 'none' }); }
      }
    });
  },

  doSeed() {
    const that = this;
    wx.showModal({
      title: '导入内置规则',
      content: '把已沉淀的配单基础规则写入平台规则库（已有同名规则会保留，不覆盖你的修改）。',
      success: async function (res) {
        if (!res.confirm) return;
        wx.showLoading({ title: '导入中…' });
        try {
          const r = await ai.rulesSeed();
          wx.hideLoading();
          if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '导入失败', icon: 'none' });
          wx.showToast({ title: '新增 ' + (r.added || 0) + ' 条规则', icon: 'none' });
          that.load();
        } catch (e) { wx.hideLoading(); wx.showToast({ title: '导入失败', icon: 'none' }); }
      }
    });
  },

  // ── v1.6.137：批量上传规则表格（xlsx / xls / csv / 粘贴 Excel 文本） ──
  openBatch() {
    if (!this.data.canEdit) return;
    this.setData({ batch: emptyBatch() });
    this.setData({ 'batch.show': true });
  },
  closeBatch() {
    if (this.data.batch.submitting) return;
    this.setData({ 'batch.show': false });
  },
  toggleBatchPaste() { this.setData({ 'batch.pasteOpen': !this.data.batch.pasteOpen }); },
  onBatchPaste(e) { this.setData({ 'batch.pasteText': e.detail.value }); },
  pickBatchMode(e) {
    const m = e.currentTarget.dataset.m === 'overwrite' ? 'overwrite' : 'skip';
    this.setData({ 'batch.mode': m });
  },

  chooseBatchFile() {
    if (!this.data.canEdit) return;
    if (!XLSX) return wx.showToast({ title: '表格解析库未加载，稍后重试', icon: 'none' });
    const that = this;
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      // 扩展名不带点：带点在 PC 微信下会静默不响应
      extension: ['xlsx', 'xls', 'csv'],
      success: function (res) {
        const f = (res.tempFiles || [])[0];
        if (f) that.readBatchFile(f.path, f.name || '规则表格');
      },
      fail: function (err) {
        const msg = String((err && err.errMsg) || '');
        if (msg.indexOf('cancel') >= 0) return;
        wx.showModal({
          title: '这里选不了文件',
          content: '开发者工具不支持微信文件选择。请改用「粘贴表格内容」，或在真机 / PC 微信里操作。',
          showCancel: false
        });
      }
    });
  },

  readBatchFile(path, name) {
    const isCsv = /\.csv$/i.test(String(name || ''));
    const that = this;
    wx.getFileSystemManager().readFile({
      filePath: path,
      encoding: isCsv ? 'utf8' : undefined,
      success: function (r) {
        let matrix = null;
        try {
          if (isCsv) matrix = RI.textToMatrix(r.data);
          else {
            const wb = XLSX.read(r.data, { type: 'array' });
            matrix = that.pickRulesSheetMatrix(wb);
          }
        } catch (e) { matrix = null; }
        that.applyBatchMatrix(matrix, name);
      },
      fail: function () { wx.showToast({ title: '读取文件失败', icon: 'none' }); }
    });
  },

  // 多张工作表：优先取第一张能认出表头（标题 + 内容）的表；都认不出就取第一张非空表
  pickRulesSheetMatrix(wb) {
    const names = (wb && wb.SheetNames) || [];
    let fallback = null;
    for (let i = 0; i < names.length; i++) {
      const ws = wb.Sheets[names[i]];
      if (!ws) continue;
      let rows = [];
      try { rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' }); } catch (e) { rows = []; }
      if (!rows || !rows.length) continue;
      const mx = rows.map(function (row) {
        return (row || []).map(function (c) { return c == null ? '' : String(c); });
      });
      if (RI.findRulesHeader(mx)) return mx;
      if (!fallback) fallback = mx;
    }
    return fallback || [];
  },

  confirmBatchPaste() {
    const text = String(this.data.batch.pasteText || '').trim();
    if (!text) return wx.showToast({ title: '先粘贴表格内容', icon: 'none' });
    this.applyBatchMatrix(RI.textToMatrix(text), '粘贴内容');
  },

  applyBatchMatrix(matrix, name) {
    if (!matrix || !matrix.length) {
      wx.showModal({
        title: '解析失败',
        content: '文件里没读到有效表格。请确认是 .xlsx / .xls / .csv，且第一行表头包含「标题」和「内容」两列。',
        showCancel: false
      });
      return;
    }
    const parsed = RI.parseRulesMatrix(matrix);
    if (!parsed.list.length) {
      const why = parsed.invalid.length
        ? parsed.invalid.slice(0, 3).map(function (x) { return '第 ' + x.row + ' 行：' + x.reason; }).join('；')
        : '没有可导入的行';
      wx.showModal({
        title: '没有可导入的规则',
        content: '表格第一行需要是表头：分类 / 优先级 / 标题 / 内容 / 启用；' + why,
        showCancel: false
      });
      return;
    }
    const list = parsed.list;
    this.setData({
      'batch.fileName': name || '',
      'batch.parsed': { list: list, invalid: parsed.invalid, dupInFile: parsed.dupInFile, totalRows: parsed.totalRows, headerFound: parsed.headerFound },
      'batch.preview': list.slice(0, BATCH_PREVIEW_MAX),
      'batch.more': Math.max(0, list.length - BATCH_PREVIEW_MAX),
      'batch.invalidShow': parsed.invalid.slice(0, BATCH_INVALID_MAX)
    });
  },

  async submitBatch() {
    const b = this.data.batch;
    if (b.submitting) return;
    const parsed = b.parsed;
    if (!parsed || !parsed.list || !parsed.list.length) return wx.showToast({ title: '请先选择表格或粘贴内容', icon: 'none' });
    const that = this;
    this.setData({ 'batch.submitting': true });
    wx.showLoading({ title: '上传中…', mask: true });
    try {
      const r = await ai.rulesBatch({ scope: this.data.scope, mode: b.mode, items: parsed.list });
      wx.hideLoading();
      this.setData({ 'batch.submitting': false });
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '上传失败', icon: 'none' });
      const parts = [];
      if (r.added) parts.push('新增 ' + r.added + ' 条');
      if (r.updated) parts.push('覆盖更新 ' + r.updated + ' 条');
      if (r.skipped) parts.push('同名跳过 ' + r.skipped + ' 条');
      if (r.failed) parts.push('失败 ' + r.failed + ' 条');
      wx.showModal({
        title: '上传完成',
        content: (parts.length ? parts.join('，') : '没有变化') + '。已写入' + (that.data.scope === 'company' ? '本公司' : '平台') + '规则库，AI 配单时自动生效。',
        showCancel: false,
        success: function () { that.setData({ 'batch.show': false }); that.load(); }
      });
    } catch (e) {
      wx.hideLoading();
      this.setData({ 'batch.submitting': false });
      wx.showToast({ title: '上传失败', icon: 'none' });
    }
  },

  exportTemplate() {
    if (!XLSX) return wx.showToast({ title: '表格库未加载，稍后重试', icon: 'none' });
    try {
      const aoa = RI.templateMatrix();
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = [{ wch: 12 }, { wch: 8 }, { wch: 26 }, { wch: 60 }, { wch: 8 }];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '配单规则');
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fp = wx.env.USER_DATA_PATH + '/配单规则导入模板.xlsx';
      const that = this;
      wx.getFileSystemManager().writeFile({
        filePath: fp, data: buf,
        success: function () {
          wx.showModal({
            title: '模板已生成',
            content: '《配单规则导入模板.xlsx》已生成。第一行表头保留：分类 / 优先级 / 标题 / 内容 / 启用；填好后回到这里「选择表格文件」上传。',
            showCancel: false,
            success: function () { that._saveOrOpen(fp, '配单规则导入模板.xlsx'); }
          });
        },
        fail: function () { wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
      });
    } catch (e) { wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
  },

  _saveOrOpen(filePath, name) {
    const openDoc = function () {
      wx.openDocument({
        filePath: filePath, fileType: 'xlsx', showMenu: true,
        fail: function () { wx.showToast({ title: '打开失败，请用真机 / PC 微信重试', icon: 'none' }); }
      });
    };
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({
        filePath: filePath,
        success: function () { wx.showToast({ title: '已保存：' + (name || '表格'), icon: 'none' }); },
        fail: openDoc
      });
    } else openDoc();
  }
}));
