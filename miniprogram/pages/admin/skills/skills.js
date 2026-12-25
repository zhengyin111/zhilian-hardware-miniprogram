// pages/admin/skills/skills.js —— 技能库（v1.8.15）
// 独立入口：把技能保存到小程序，方便 AI 配单时调用；仅超管可编辑；每个技能可按身份开放「可见」「可调用」。
const { themed } = require('../../../utils/theme');
const ai = require('../../../services/ai');
const SI = require('../../../utils/skills-import');
let XLSX = null;
try { XLSX = require('../vendor/xlsx.full.min.js'); } catch (e) { XLSX = null; }

const ROLE_OPTS = [
  { key: 'visitor', label: '访客' },
  { key: 'wholesaler', label: '工程商' },
  { key: 'dealer', label: '经销商' }
];

Page(themed({
  data: {
    items: [],
    loading: false,
    canEdit: false,
    myRole: 'visitor',
    roleOpts: ROLE_OPTS,
    // v1.8.16：批量上传技能（xlsx / csv / 粘贴 Excel 文本）
    batch: {
      show: false, submitting: false, mode: 'skip', pasteOpen: false, pasteText: '',
      fileName: '', parsed: null, preview: [], more: 0, invalidShow: [], dupInFile: 0
    },
    form: {
      show: false, id: '', name: '', desc: '', content: '', tagsText: '',
      visibleAll: true, callableAll: true,
      visibleRoles: { visitor: true, wholesaler: true, dealer: true },
      callableRoles: { visitor: true, wholesaler: true, dealer: true },
      enabled: true
    }
  },

  onLoad() { this.load(); },
  onShow() { this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const r = await ai.skillsList();
      if (!r || !r.success) {
        wx.showToast({ title: (r && r.errMsg) || '加载技能库失败', icon: 'none' });
        this.setData({ loading: false, items: [], canEdit: false });
        return;
      }
      this.setData({
        items: r.items || [], canEdit: !!r.canEdit, myRole: r.myRole || 'visitor', loading: false
      });
    } catch (e) {
      this.setData({ loading: false, items: [] });
      wx.showToast({ title: '加载技能库失败', icon: 'none' });
    }
  },

  goBack() { wx.navigateBack({ delta: 1 }); },
  noop() {},

  _rolesToObj(list) {
    const arr = Array.isArray(list) ? list : [];
    return { visitor: arr.indexOf('visitor') >= 0, wholesaler: arr.indexOf('wholesaler') >= 0, dealer: arr.indexOf('dealer') >= 0 };
  },
  _objToRoles(obj) {
    return ROLE_OPTS.map(function (x) { return x.key; }).filter(function (k) { return obj && obj[k]; });
  },

  openAdd() {
    if (!this.data.canEdit) return;
    this.setData({
      form: {
        show: true, id: '', name: '', desc: '', content: '', tagsText: '',
        visibleAll: true, callableAll: true,
        visibleRoles: { visitor: true, wholesaler: true, dealer: true },
        callableRoles: { visitor: true, wholesaler: true, dealer: true },
        enabled: true
      }
    });
  },

  openEdit(e) {
    if (!this.data.canEdit) return;
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    const vRoles = this._rolesToObj(it.visibleRoles);
    const cRoles = this._rolesToObj(it.callableRoles);
    this.setData({
      form: {
        show: true, id: it.id, name: it.name || '', desc: it.desc || '', content: it.content || '',
        tagsText: Array.isArray(it.tags) ? it.tags.join(',') : '',
        visibleAll: !!(vRoles.visitor && vRoles.wholesaler && vRoles.dealer),
        callableAll: !!(cRoles.visitor && cRoles.wholesaler && cRoles.dealer),
        visibleRoles: vRoles, callableRoles: cRoles, enabled: it.enabled !== false
      }
    });
  },

  closeForm() { this.setData({ 'form.show': false }); },
  onName(e) { this.setData({ 'form.name': e.detail.value }); },
  onDesc(e) { this.setData({ 'form.desc': e.detail.value }); },
  onContent(e) { this.setData({ 'form.content': e.detail.value }); },
  onTags(e) { this.setData({ 'form.tagsText': e.detail.value }); },
  onEnabled(e) { this.setData({ 'form.enabled': !!e.detail.value }); },
  toggleVisibleAll(e) {
    const on = !!e.detail.value;
    this.setData({ 'form.visibleAll': on, 'form.visibleRoles': { visitor: on, wholesaler: on, dealer: on } });
  },
  toggleCallableAll(e) {
    const on = !!e.detail.value;
    this.setData({ 'form.callableAll': on, 'form.callableRoles': { visitor: on, wholesaler: on, dealer: on } });
  },
  toggleRole(e) {
    const d = (e.currentTarget && e.currentTarget.dataset) || {};
    const kind = d.kind === 'callable' ? 'callableRoles' : 'visibleRoles';
    const role = d.role;
    const cur = Object.assign({}, this.data.form[kind] || {});
    cur[role] = !cur[role];
    const allOn = !!(cur.visitor && cur.wholesaler && cur.dealer);
    const patch = {};
    patch['form.' + kind] = cur;
    if (kind === 'visibleRoles') patch['form.visibleAll'] = allOn;
    else patch['form.callableAll'] = allOn;
    this.setData(patch);
  },

  // ── v1.8.16：批量上传技能（表格 / 粘贴 Excel 文本） ──
  openBatch() {
    if (!this.data.canEdit) return;
    this.setData({ batch: { show: true, submitting: false, mode: 'skip', pasteOpen: false, pasteText: '', fileName: '', parsed: null, preview: [], more: 0, invalidShow: [], dupInFile: 0 } });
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
      extension: ['xlsx', 'xls', 'csv'],
      success: function (res) {
        const f = (res.tempFiles || [])[0];
        if (f) that.readBatchFile(f.path, f.name || '技能表格');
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
          if (isCsv) matrix = SI.textToMatrix(r.data);
          else {
            const wb = XLSX.read(r.data, { type: 'array' });
            matrix = that.pickSkillsSheetMatrix(wb);
          }
        } catch (e) { matrix = null; }
        that.applyBatchMatrix(matrix, name);
      },
      fail: function () { wx.showToast({ title: '读取文件失败', icon: 'none' }); }
    });
  },

  pickSkillsSheetMatrix(wb) {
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
      if (SI.findSkillsHeader(mx)) return mx;
      if (!fallback) fallback = mx;
    }
    return fallback || [];
  },

  confirmBatchPaste() {
    const text = String(this.data.batch.pasteText || '').trim();
    if (!text) return wx.showToast({ title: '先粘贴表格内容', icon: 'none' });
    this.applyBatchMatrix(SI.textToMatrix(text), '粘贴内容');
  },

  applyBatchMatrix(matrix, name) {
    if (!matrix || !matrix.length) {
      wx.showModal({
        title: '解析失败',
        content: '文件里没读到有效表格。请确认是 .xlsx / .xls / .csv，且第一行表头包含「名称」和「内容」两列。',
        showCancel: false
      });
      return;
    }
    const parsed = SI.parseSkillsMatrix(matrix);
    if (!parsed.list.length) {
      const why = parsed.invalid.length
        ? parsed.invalid.slice(0, 3).map(function (x) { return '第 ' + x.row + ' 行：' + x.reason; }).join('；')
        : '没有可导入的行';
      wx.showModal({
        title: '没有可导入的技能',
        content: '表格第一行需要是表头：名称 / 简介 / 内容 / 标签 / 可见身份 / 可调用身份 / 启用；' + why,
        showCancel: false
      });
      return;
    }
    const list = parsed.list;
    this.setData({
      'batch.fileName': name || '',
      'batch.parsed': { list: list, invalid: parsed.invalid, dupInFile: parsed.dupInFile, totalRows: parsed.totalRows, headerFound: parsed.headerFound },
      'batch.preview': list.slice(0, 8),
      'batch.more': Math.max(0, list.length - 8),
      'batch.invalidShow': parsed.invalid.slice(0, 6),
      'batch.dupInFile': parsed.dupInFile || 0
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
      const r = await ai.skillsBatch({ mode: b.mode, items: parsed.list });
      wx.hideLoading();
      this.setData({ 'batch.submitting': false });
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '上传失败', icon: 'none' });
      const parts = [];
      if (r.added) parts.push('新增 ' + r.added + ' 个');
      if (r.updated) parts.push('覆盖更新 ' + r.updated + ' 个');
      if (r.skipped) parts.push('同名跳过 ' + r.skipped + ' 个');
      if (r.failed) parts.push('失败 ' + r.failed + ' 个');
      wx.showModal({
        title: '上传完成',
        content: (parts.length ? parts.join('，') : '没有变化') + '。已写入技能库，AI 配单时按身份可调用。',
        showCancel: false,
        success: function () { that.setData({ 'batch.show': false }); that.load(); }
      });
    } catch (e) {
      wx.hideLoading();
      this.setData({ 'batch.submitting': false });
      wx.showToast({ title: '上传失败', icon: 'none' });
    }
  },

  async saveSkill() {
    const f = this.data.form;
    if (!f.name || !f.name.trim()) return wx.showToast({ title: '请填写技能名称', icon: 'none' });
    if (!f.content || !f.content.trim()) return wx.showToast({ title: '请填写技能内容', icon: 'none' });
    const visibleRoles = this._objToRoles(f.visibleRoles);
    const callableRoles = this._objToRoles(f.callableRoles);
    if (!visibleRoles.length) return wx.showToast({ title: '至少选择一个可见身份', icon: 'none' });
    if (!callableRoles.length) return wx.showToast({ title: '至少选择一个可调用身份', icon: 'none' });
    wx.showLoading({ title: '保存中…' });
    try {
      const payload = {
        id: f.id,
        name: f.name.trim(),
        desc: String(f.desc || '').trim().slice(0, 200),
        content: f.content.trim(),
        tags: String(f.tagsText || '').split(/[,，]/).map(function (x) { return x.trim(); }).filter(Boolean),
        visibleRoles: visibleRoles,
        callableRoles: callableRoles,
        enabled: f.enabled !== false
      };
      const r = f.id ? await ai.skillUpdate(payload) : await ai.skillAdd(payload);
      wx.hideLoading();
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '保存失败', icon: 'none' });
      wx.showToast({ title: '已保存', icon: 'none' });
      this.setData({ 'form.show': false });
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '保存失败', icon: 'none' });
    }
  },

  async toggleSkill(e) {
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    try {
      const r = await ai.skillToggle(id, !it.enabled);
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '操作失败', icon: 'none' });
      this.load();
    } catch (err) { wx.showToast({ title: '操作失败', icon: 'none' }); }
  },

  // v1.8.43：设为默认 —— 设置后用户每次配单默认调用该技能（同一时间只有一个默认）
  async toggleDefault(e) {
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    const nextOn = !it.isDefault;
    try {
      const r = await ai.skillSetDefault(id, nextOn);
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '操作失败', icon: 'none' });
      wx.showToast({ title: nextOn ? '已设为默认技能' : '已取消默认', icon: 'none' });
      this.load();
    } catch (err) { wx.showToast({ title: '操作失败', icon: 'none' }); }
  },

  removeSkill(e) {
    const id = e.currentTarget.dataset.id;
    const that = this;
    wx.showModal({
      title: '删除技能',
      content: '删除后 AI 将不能再调用这个技能，确定删除吗？',
      success: async function (res) {
        if (!res.confirm) return;
        try {
          const r = await ai.skillRemove(id);
          if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '删除失败', icon: 'none' });
          wx.showToast({ title: '已删除', icon: 'none' });
          that.load();
        } catch (err) { wx.showToast({ title: '删除失败', icon: 'none' }); }
      }
    });
  },

  roleLabel(list) {
    const map = { visitor: '访客', wholesaler: '工程商', dealer: '经销商' };
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length || arr.length >= 3) return '全部身份';
    return arr.map(function (k) { return map[k] || k; }).join('、');
  }

}));
