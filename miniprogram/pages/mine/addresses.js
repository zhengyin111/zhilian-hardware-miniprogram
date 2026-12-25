const { themed } = require('../../utils/theme');
// pages/mine/addresses.js
// 收货地址管理：列表 + 新增/编辑（弹层表单）+ 设默认 + 删除。
// v1.6.59：地址簿收归「我的公司」共享，公司管理员维护，普通员工只读选用；
//   云端 addresses 按 companyId 返回共享池并下发 canEdit，这里同步隐藏编辑入口并二次拦截。
const { callFunction } = require('../../utils/cloud');

const EMPTY_FORM = { id: '', name: '', phone: '', address: '' };
const NO_EDIT = '普通员工不能编辑公司地址，请联系公司管理员维护';

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 我的', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 我的' });
  },

  data: {
    list: [],        // 全量（云端已按 默认 → 常用次数 → 最近更新 排好）
    rows: [],        // 搜索过滤后实际渲染的行
    kw: '',
    loading: true,
    canEdit: false,      // 公司管理员 / 未加入公司的个人用户 = true；公司普通员工 = false
    isCompany: false,    // 是否公司共享地址簿
    showForm: false,
    form: EMPTY_FORM,
    saving: false
  },

  onShow() { this.refresh(); },

  refresh() {
    const that = this;
    this.setData({ loading: true });
    callFunction('addresses', { action: 'list' }).then(function (res) {
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');
      that.setData({
        list: res.list || [], loading: false,
        canEdit: res.canEdit !== false,
        isCompany: !!res.isCompany
      });
      that.applyFilter();
    }).catch(function (e) {
      that.setData({ loading: false });
      wx.showToast({ title: String((e && e.message) || e || '读取失败'), icon: 'none' });
    });
  },

  // 普通员工只读：所有写操作前端先拦，云端再兜一层
  guardEdit() {
    if (this.data.canEdit === false) {
      wx.showToast({ title: NO_EDIT, icon: 'none' });
      return false;
    }
    return true;
  },

  // 搜索常用地址：联系人 / 手机号 / 地址关键词，本地过滤（地址簿上限 20 条，够用且零延迟）
  onKw(e) {
    this.setData({ kw: e.detail.value || '' });
    this.applyFilter();
  },
  clearKw() {
    this.setData({ kw: '' });
    this.applyFilter();
  },
  applyFilter() {
    const kw = (this.data.kw || '').trim().toLowerCase();
    const rows = (this.data.list || []).map(function (a) {
      return Object.assign({}, a, {
        // 「用过几次」直接写在卡片上：这是管理员/用户判断哪条是常用地址的依据
        useTag: Number(a.useCount) > 0 ? '常用 ' + a.useCount + ' 次' : ''
      });
    });
    const hit = kw ? rows.filter(function (r) {
      return ((r.name || '') + ' ' + (r.phone || '') + ' ' + (r.address || '')).toLowerCase().indexOf(kw) >= 0;
    }) : rows;
    this.setData({ rows: hit });
  },

  openAdd() {
    if (!this.guardEdit()) return;
    this.setData({ showForm: true, form: EMPTY_FORM });
  },

  openEdit(e) {
    if (!this.guardEdit()) return;
    const it = this.data.list.find(x => x._id === e.currentTarget.dataset.id);
    if (!it) return;
    this.setData({ showForm: true, form: { id: it._id, name: it.name || '', phone: it.phone || '', address: it.address || '' } });
  },

  closeForm() { this.setData({ showForm: false }); },
  stopBubble() {},

  onField(e) {
    const k = e.currentTarget.dataset.field;
    this.setData({ ['form.' + k]: e.detail.value });
  },

  async save() {
    if (!this.guardEdit()) return;
    if (this.data.saving) return;
    const f = this.data.form;
    if (!f.name.trim()) { wx.showToast({ title: '请填写联系人', icon: 'none' }); return; }
    if (!f.address.trim()) { wx.showToast({ title: '请填写详细地址', icon: 'none' }); return; }
    this.setData({ saving: true });
    try {
      const action = f.id ? 'update' : 'add';
      const res = await callFunction('addresses', Object.assign({ action: action }, f));
      if (!res || res.success === false) throw new Error(res && res.errMsg || '保存失败');
      this.setData({ showForm: false });
      wx.showToast({ title: '已保存', icon: 'success' });
      this.refresh();
    } catch (e) {
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ saving: false });
    }
  },

  async setDefault(e) {
    if (!this.guardEdit()) return;
    const id = e.currentTarget.dataset.id;
    const it = this.data.list.find(x => x._id === id);
    if (!it || it.isDefault) return;
    try {
      const res = await callFunction('addresses', { action: 'setDefault', id: id });
      if (!res || res.success === false) throw new Error(res && res.errMsg || '操作失败');
      wx.showToast({ title: '已设为默认', icon: 'success' });
      this.refresh();
    } catch (e2) {
      wx.showToast({ title: String((e2 && e2.message) || e2), icon: 'none' });
    }
  },

  // 删除：弹确认（modal.confirm 的文案已做 4 字内截断与失败回传，这里直接用 wx 简版也行，但统一走工具）
  async remove(e) {
    if (!this.guardEdit()) return;
    const id = e.currentTarget.dataset.id;
    const it = this.data.list.find(x => x._id === id);
    if (!it) return;
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({ title: '删除地址', content: '删除「' + (it.address || '').slice(0, 20) + '」？', confirmText: '删除' });
    if (!cr.ok) return;
    try {
      const res = await callFunction('addresses', { action: 'remove', id: id });
      if (!res || res.success === false) throw new Error(res && res.errMsg || '删除失败');
      wx.showToast({ title: '已删除', icon: 'success' });
      this.refresh();
    } catch (e2) {
      wx.showToast({ title: String((e2 && e2.message) || e2), icon: 'none' });
    }
  }
}));
