// pages/admin/relations/relations.js —— 产品关联 / 必配关系（v1.6.158）
// 性质：结构化「必配关系」（父型号/系列/类别 → 必配角色 + 最少数量）。
//   与规则库（自然语言指令）不同：这里会被 aiChat 用来做「清单必配校验」（后续接入），也是模型理解的提示来源。
const { themed } = require('../../../utils/theme');
const ai = require('../../../services/ai');

const PARENT_TYPES = ['model', 'series', 'category'];
const TYPE_LABEL = { model: '按型号', series: '按系列', category: '按类别' };
// v1.8.54：qtyBy 增加 perItem（按数量联动）—— 必配项数量 = 父项数量 × factor（1:1 同数 / 每个父配 N 个）
const QTY_UNITS = ['fixed', 'slot', 'port', 'perItem'];
const QTY_LABEL = { fixed: '固定', slot: '按槽位', port: '按端口', perItem: '按数量联动' };
const SCOPE_LABEL = { global: '平台', company: '本公司', personal: '个人' };

function emptyReq() { return { role: '', min: 1, qtyBy: 'fixed', factor: 1, hint: '' }; }
function emptyForm() {
  return { show: false, id: '', name: '', parentType: 'model', parent: '', required: [emptyReq()], enabled: true };
}
function reqRows(r) {
  return (r.required || []).map(function (x) {
    return { role: x.role, min: x.min || 1, qtyBy: x.qtyBy || 'fixed', factor: x.factor || 1, qtyByLabel: QTY_LABEL[x.qtyBy || 'fixed'], hint: x.hint || '' };
  });
}
// 给列表项算一个易读的「必配」文本，如「机框≥1、引擎≥1（按槽位）、电源≥1」「分光口 与分光模块同数（1:1）」
function reqText(r) {
  return (r.required || []).map(function (x) {
    if (x.qtyBy === 'perItem') {
      const f = Math.max(1, Number(x.factor) || 1);
      return x.role + (f > 1 ? ('×' + f + ' ×「' + (r.parent || '') + '」数量') : '（数量 1:1 同数）');
    }
    return x.role + '≥' + (x.min || 1) + (x.qtyBy === 'slot' ? '（按槽位）' : (x.qtyBy === 'port' ? '（按端口）' : ''));
  }).join('、');
}

Page(themed({
  data: {
    items: [],
    loading: false,
    noAuth: false,
    typeLabels: TYPE_LABEL,
    qtyLabels: QTY_LABEL,
    form: emptyForm(),
    reqList: []
  },

  onLoad() { this.load(); },
  onShow() { this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const r = await ai.relationsList();
      if (!r || !r.success) {
        this.setData({ loading: false, items: [], noAuth: true });
        wx.showToast({ title: (r && r.errMsg) || '加载产品关联失败', icon: 'none' });
        return;
      }
      const items = (r.items || []).map(function (x) {
        return Object.assign({}, x, {
          typeLabel: TYPE_LABEL[x.parentType] || '按型号',
          sourceLabel: x.source === 'chatAutoRelation' ? 'AI 自动' : (x.source === 'chatRuleAuto' ? 'AI 自动' : ''),
          scopeLabel: SCOPE_LABEL[x.scope || 'global'] || '平台',
          reqText: reqText(x),
          required: (x.required || []).map(function (rr) {
            return Object.assign({}, rr, { qtyByLabel: QTY_LABEL[rr.qtyBy || 'fixed'] || '' });
          })
        });
      });
      this.setData({ items: items, loading: false, noAuth: false });
    } catch (e) {
      this.setData({ loading: false, items: [] });
      wx.showToast({ title: '加载产品关联失败', icon: 'none' });
    }
  },

  goBack() { wx.navigateBack({ delta: 1 }); },
  noop() {},

  openAdd() {
    const f = emptyForm();
    f.show = true; // v1.8.3：emptyForm 的 show 是 false（页面初始态），新增时必须显式打开弹层
    this.setData({ form: f, reqList: f.required });
  },
  openEdit(e) {
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    const required = (it.required && it.required.length ? it.required : [emptyReq()]).map(function (x) {
      return { role: x.role || '', min: x.min || 1, qtyBy: x.qtyBy || 'fixed', hint: x.hint || '' };
    });
    this.setData({ form: { show: true, id: it.id, name: it.name || '', parentType: it.parentType || 'model', parent: it.parent || '', required: required, enabled: it.enabled !== false }, reqList: required });
  },
  closeForm() { this.setData({ 'form.show': false }); },
  onName(e) { this.setData({ 'form.name': e.detail.value }); },
  onParent(e) { this.setData({ 'form.parent': e.detail.value }); },
  pickType(e) { this.setData({ 'form.parentType': e.currentTarget.dataset.t }); },

  // 必配项编辑：index 对应的 required
  onReqRole(e) { this._setReq(Number(e.currentTarget.dataset.i), 'role', e.detail.value); },
  onReqMin(e) { this._setReq(Number(e.currentTarget.dataset.i), 'min', e.detail.value); },
  onReqFactor(e) { this._setReq(Number(e.currentTarget.dataset.i), 'factor', e.detail.value); },
  onReqHint(e) { this._setReq(Number(e.currentTarget.dataset.i), 'hint', e.detail.value); },
  pickQtyBy(e) {
    const i = Number(e.currentTarget.dataset.i);
    const v = QTY_UNITS.indexOf(e.currentTarget.dataset.u) >= 0 ? e.currentTarget.dataset.u : 'fixed';
    this._setReq(i, 'qtyBy', v);
    // v1.8.54：切到「按数量联动」时默认 factor=1（1:1 同数），没有就补上
    if (v === 'perItem') {
      const cur = (this.data.reqList || [])[i] || {};
      if (!cur.factor || Number(cur.factor) < 1) this._setReq(i, 'factor', 1);
    }
  },
  _setReq(i, key, val) {
    const arr = (this.data.reqList || []).map(function (x) { return Object.assign({}, x); });
    if (!arr[i]) return;
    arr[i][key] = val;
    this.setData({ reqList: arr, 'form.required': arr });
  },
  addReq() {
    const arr = (this.data.reqList || []).concat([emptyReq()]);
    this.setData({ reqList: arr, 'form.required': arr });
  },
  removeReq(e) {
    const i = Number(e.currentTarget.dataset.i);
    const arr = (this.data.reqList || []).filter(function (_, k) { return k !== i; });
    const fixedArr = arr.length ? arr : [emptyReq()];
    this.setData({ reqList: fixedArr, 'form.required': fixedArr });
  },

  async saveRelation() {
    const f = this.data.form;
    if (!String(f.parent || '').trim()) return wx.showToast({ title: '请填写要关联的型号 / 系列 / 类别', icon: 'none' });
    const req = (this.data.reqList || []).map(function (x) {
      const qtyBy = QTY_UNITS.indexOf(x.qtyBy) >= 0 ? x.qtyBy : 'fixed';
      const item = { role: String(x.role || '').trim(), min: Math.max(1, Math.round(Number(x.min) || 1)), qtyBy: qtyBy, hint: String(x.hint || '').trim() };
      if (qtyBy === 'perItem') item.factor = Math.max(1, Math.round(Number(x.factor) || 1));
      return item;
    }).filter(function (x) { return x.role; });
    if (!req.length) return wx.showToast({ title: '至少填一条必配项（角色 + 最少数量）', icon: 'none' });
    wx.showLoading({ title: '保存中…' });
    try {
      const payload = { id: f.id, name: String(f.name || '').trim(), parentType: f.parentType || 'model', parent: String(f.parent || '').trim(), required: req, enabled: f.enabled !== false };
      const r = f.id ? await ai.relationsUpdate(payload) : await ai.relationsAdd(payload);
      wx.hideLoading();
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '保存失败', icon: 'none' });
      wx.showToast({ title: '已保存', icon: 'none' });
      this.setData({ 'form.show': false });
      this.load();
    } catch (e) { wx.hideLoading(); wx.showToast({ title: '保存失败', icon: 'none' }); }
  },

  async toggleRel(e) {
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    try {
      const r = await ai.relationsToggle(id, !it.enabled);
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '操作失败', icon: 'none' });
      this.load();
    } catch (err) { wx.showToast({ title: '操作失败', icon: 'none' }); }
  },

  removeRel(e) {
    const id = e.currentTarget.dataset.id;
    const that = this;
    wx.showModal({
      title: '删除产品关联',
      content: '删除后这条必配关系不再生效，确定删除吗？',
      success: async function (res) {
        if (!res.confirm) return;
        try {
          const r = await ai.relationsRemove(id);
          if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '删除失败', icon: 'none' });
          wx.showToast({ title: '已删除', icon: 'none' });
          that.load();
        } catch (err) { wx.showToast({ title: '删除失败', icon: 'none' }); }
      }
    });
  }
}));
