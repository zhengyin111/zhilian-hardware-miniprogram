const { themed } = require('../../utils/theme');
// pages/company/company.js
// 「我的公司」：用户端公司管理。任何人可建公司，主账号管理成员（手机号邀请 / 邀请码），一人仅一家。
const { callFunction } = require('../../utils/cloud');
const { confirm } = require('../../utils/modal');
const { isSuper } = require('../../utils/auth');

// 邀请转发专用封面（避免转发时暴露小程序实时画面）
const INVITE_COVER = '/images/invite-cover.png';

function maskPhone(p) {
  const s = String(p || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '****' + s.slice(-4);
}

Page(themed({
  data: {
    loading: true,
    company: null,           // 我已加入的公司（含成员 / 邀请列表）
    addrCount: 0,             // v1.8.60：地址条数角标（0 不渲染）
    receivedInvites: [],      // 发给本人的待接受邀请（手机号邀请）
    pendingCode: '',          // 通过分享码申请后的状态文案
    form: { company: '', name: '', phone: '', address: '' },
    invitePhone: '',
    inviteCode: '',           // 本公司的邀请码（生成后展示）
    busy: false,
    // v1.5.100：公司信息编辑 + 员工管理折叠 + 移交/注销
    canEditCompany: false,    // 本人是否公司管理员（创建者 / 被提名人）
    editingCompany: false,
    editForm: { company: '', name: '', phone: '', address: '' },
    showMembers: false,
    showInvite: false      // 邀请员工展开态（v1.5.105：独立菜单行）
  },

  onLoad(options) {
    // 通过分享卡进入：携带邀请码，自动申请加入
    if (options && options.code) {
      this.joinByCode(options.code);
    }
  },

  onShow() {
    this.load();
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },

  async load() {
    this.setData({ loading: true });
    try {
      const res = await callFunction('customers', { action: 'myCompany' });
      if (res && res.success) {
        const c = res.company;
        if (c && c.members) {
          c.members = c.members.map((m) => {
          const isCompanyAdmin = !!m.isCompanyAdmin;
          return Object.assign({}, m, {
            phoneMask: maskPhone(m.phone),
            // v1.5.165：身份只分公司管理员 / 员工（云端 roleText 为准；老版本云函数未下发时本机兜底同口径）
            roleText: m.roleText || (isCompanyAdmin ? '公司管理员' : '员工'),
            tierKey: m.tierKey || 'visitor',
            // v1.6.11：平台管理员档成员照常归公司管；只有超管（平台所有者）不归公司管
            isSuper: !!m.isSuper
          });
        });
        }
        // 加入申请的 openid 是 28 位连续英文数字，整串塞进卡片会挤爆布局；
        // 展示只留头尾各 4-6 位，审批动作走的是邀请 id，不依赖完整 openid。
        if (c && c.invites) {
          c.invites = c.invites.map((iv) => Object.assign({}, iv, {
            toOpenidShort: iv.toOpenid ? (iv.toOpenid.slice(0, 6) + '…' + iv.toOpenid.slice(-4)) : ''
          }));
        }
        this.setData({
          company: c, receivedInvites: res.receivedInvites || [], loading: false,
          // v1.5.100：公司管理员（创建者 / 被提名人）才能编辑公司信息
          canEditCompany: !!(c && (c.isOwner || c.companyAdmin))
        });
        // v1.8.60：拉一次地址条数 → 「📍 地址管理（公司共享）」行角标（不阻塞页面；失败静默为 0）
        try {
          callFunction('addresses', { action: 'list' }).then((ar) => {
            if (ar && ar.success) this.setData({ addrCount: (ar.list || []).length });
          }).catch(function () {});
        } catch (eA) {}
      } else {
        this.setData({ loading: false });
        wx.showToast({ title: (res && res.errMsg) || '加载失败', icon: 'none' });
      }
    } catch (e) {
      this.setData({ loading: false });
      wx.showToast({ title: e.message || '网络异常', icon: 'none' });
    }
  },

  // ===== 创建公司 =====
  onFormInput(e) {
    const field = e.currentTarget.dataset.field;
    this.setData({ ['form.' + field]: e.detail.value });
  },
  async doCreate() {
    const f = this.data.form;
    if (!f.company.trim()) { wx.showToast({ title: '请填写公司名称', icon: 'none' }); return; }
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const res = await callFunction('customers', {
        action: 'createCompany',
        company: f.company.trim(), name: f.name.trim(),
        phone: f.phone.trim(), address: f.address.trim()
      });
      if (res && res.success) {
        wx.showToast({ title: '公司已创建', icon: 'success' });
        this.setData({ form: { company: '', name: '', phone: '', address: '' } });
        await this.load();
      } else {
        wx.showModal({ title: '创建失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (e) {
      wx.showToast({ title: e.message || '网络异常', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  // ===== 手机号邀请（主账号）=====
  onInvitePhoneInput(e) { this.setData({ invitePhone: e.detail.value }); },
  async doInvite() {
    const phone = (this.data.invitePhone || '').trim();
    if (!/^1\d{10}$/.test(phone)) { wx.showToast({ title: '请输入有效的 11 位手机号', icon: 'none' }); return; }
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const res = await callFunction('customers', { action: 'inviteByPhone', phone: phone });
      if (res && res.success) {
        wx.showToast({ title: '已发送邀请', icon: 'success' });
        this.setData({ invitePhone: '' });
        await this.load();
      } else {
        wx.showModal({ title: '邀请失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (e) {
      wx.showToast({ title: e.message || '网络异常', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  // ===== 生成邀请码（主账号）=====
  async doGenCode() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const res = await callFunction('customers', { action: 'genInviteCode' });
      if (res && res.success) {
        this.setData({ inviteCode: res.code || '' });
        wx.showToast({ title: '邀请码已生成', icon: 'success' });
      } else {
        wx.showModal({ title: '生成失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (e) {
      wx.showToast({ title: e.message || '网络异常', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },
  copyCode() {
    if (!this.data.inviteCode) return;
    wx.setClipboardData({ data: this.data.inviteCode });
  },

  // ===== 审批加入申请（主账号）=====
  async doApprove(e) {
    const id = e.currentTarget.dataset.id;
    const r = await confirm({ title: '批准加入', content: '批准后该成员即可下单并查看本公司单据。', confirmText: '批准' });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'approveJoin', id: id });
      if (res && res.success) {
        // v1.5.155：申请人若自行注册过公司，批准时云端已自动解散其原公司并以员工加入
        wx.showToast({ title: res.dissolved ? '已批准，对方原公司已自动解散' : '已批准', icon: 'none' });
        await this.load();
      } else wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },
  async doReject(e) {
    const id = e.currentTarget.dataset.id;
    try {
      const res = await callFunction('customers', { action: 'rejectJoin', id: id });
      if (res && res.success) { wx.showToast({ title: '已拒绝', icon: 'none' }); await this.load(); }
      else wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 公司信息编辑（v1.5.100，云函数 updateCompany）=====
  toggleEditCompany() {
    if (!this.data.canEditCompany) return;
    if (this.data.editingCompany) { this.setData({ editingCompany: false }); return; }
    const c = this.data.company || {};
    this.setData({
      editingCompany: true,
      editForm: { company: c.company || '', name: c.name || '', phone: c.phone || '', address: c.address || '' }
    });
  },
  onEditInput(e) {
    const field = e.currentTarget.dataset.field;
    this.setData({ ['editForm.' + field]: e.detail.value });
  },
  cancelEditCompany() { this.setData({ editingCompany: false }); },
  async doSaveCompany() {
    const f = this.data.editForm;
    if (!f.company.trim()) { wx.showToast({ title: '请填写公司名称', icon: 'none' }); return; }
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const res = await callFunction('customers', {
        action: 'updateCompany',
        company: f.company.trim(), name: f.name.trim(),
        phone: f.phone.trim(), address: f.address.trim()
      });
      if (res && res.success) {
        wx.showToast({ title: '公司信息已更新', icon: 'success' });
        this.setData({ editingCompany: false });
        await this.load();
      } else {
        wx.showModal({ title: '保存失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (e) {
      wx.showToast({ title: e.message || '网络异常', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  // ===== 成员管理折叠（v1.5.100 按截图设计收进菜单行；v1.5.165 改名「成员管理」）=====
  toggleMembers() { this.setData({ showMembers: !this.data.showMembers }); },
  // v1.6.59：地址管理收归「我的公司」，公司管理员可编辑，普通员工只读选用
  goAddresses() { wx.navigateTo({ url: '/pages/mine/addresses' }); },
  // v1.8.64：公司管理员不再算平台管理员，但保留「我的 ERP 账号」（erp 页按公司管理员身份只显示 personal 表单）
  goMyErp() { wx.navigateTo({ url: '/pages/admin/erp' }); },
  toggleInvite() {
    // v1.6.60：邀请员工入口收进「成员管理」内（不再单独占一行菜单）
    if (!this.data.showMembers) { wx.showToast({ title: '请先展开成员管理', icon: 'none' }); return; }
    if (!this.data.company) { wx.showToast({ title: '请先创建或加入公司', icon: 'none' }); return; }
    this.setData({ showInvite: !this.data.showInvite });
  },

  // ===== 移交公司（v1.5.100，与退出共用 leaveCompany 的转让链路）=====
  async doTransfer() {
    const c = this.data.company;
    const others = ((c && c.members) || []).filter((m) => m.openid !== (c && c.ownerOpenid));
    if (!others.length) {
      wx.showToast({ title: '公司内没有其他成员，无法移交，可注销公司', icon: 'none' });
      return;
    }
    const r = await confirm({
      title: '移交公司',
      content: '移交后「' + (others[0].name || '最早加入的成员') + '」将接任公司管理员（唯一超级管理员，权限一并移交），你则退出该公司。',
      confirmText: '移交退出'
    });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'leaveCompany' });
      if (res && res.success) {
        wx.showToast({ title: res.transferred ? '已移交并退出' : '已退出', icon: 'success' });
        await this.load();
      } else {
        wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 注销公司（v1.5.100，云函数 dissolveCompany：仅创建者）=====
  async doDissolve() {
    const r = await confirm({
      title: '注销公司',
      content: '注销后公司档案、成员关联与待处理邀请将被清除，成员权限收回，不可恢复。确定注销？',
      confirmText: '注销'
    });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'dissolveCompany' });
      if (res && res.success) {
        wx.showToast({ title: '公司已注销', icon: 'success' });
        await this.load();
      } else {
        wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 提名 / 取消公司管理员（v1.5.99）=====
  // 公司管理员可进管理后台、自配个人 ERP 账号；档位（定价）仍由「权限」单独管理，两者正交。
  async doSetCompanyAdmin(e) {
    const d = e.currentTarget.dataset;
    const openid = d.openid;
    const on = String(d.on) === '1';
    const members = (this.data.company && this.data.company.members) || [];
    const m = members.find((x) => x.openid === openid);
    const name = (m && m.name) || '该成员';
    const r = await confirm({
      title: on ? '提为公司管理员' : '取消公司管理员',
      content: on
        ? name + ' 将可以进入管理后台（订单 / 商品 / 客户 / ERP 对接），并使用自己的 ERP 账号密码登录。'
        : '取消后 ' + name + ' 将无法再进入管理后台。',
      confirmText: on ? '提为管理' : '取消管理'
    });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'setCompanyAdmin', openid: openid, on: on });
      if (res && res.success) {
        wx.showToast({ title: on ? '已提为公司管理员' : '已取消公司管理员', icon: 'success' });
        await this.load();
      } else {
        wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 平台管理员档（v1.6.58）：仅超管在自己公司里可授予 / 取消 =====
  // 与「价目档」正交：这里是后台身份，权限按钮只改价目。云端还会校验「目标是超管本人公司的成员」。
  async toggleMemberPlatformAdmin(e) {
    if (!isSuper()) { wx.showToast({ title: '仅超管可设置平台管理员', icon: 'none' }); return; }
    const openid = e.currentTarget.dataset.openid;
    const on = String(e.currentTarget.dataset.on) === '1';
    const members = (this.data.company && this.data.company.members) || [];
    const m = members.find((x) => x.openid === openid);
    if (!m) return;
    const r = await confirm({
      title: on ? '设为平台管理员' : '取消平台管理员',
      content: on
        ? '「' + (m.name || openid) + '」将获得平台管理员身份：可进管理后台、看全站订单。价目档仍由公司「权限」单独设置。确定吗？'
        : '取消后「' + (m.name || openid) + '」将失去平台管理员身份，回到普通员工（价目档保留）。确定吗？',
      // 🚨 confirmText 不能与系统默认取消按钮同字（例如 '取消'），也不能超过 4 个字；
      //    否则会同时出现两个「取消」按钮 / 弹窗静默失败。
      confirmText: on ? '设为管理' : '取消管理'
    });
    if (!r.ok) return;
    try {
      wx.showLoading({ title: '处理中…' });
      const res = await callFunction('adminSetPerm', { action: 'setPlatformAdmin', openid: openid, on: on });
      wx.hideLoading();
      if (res && res.success !== false) {
        wx.showToast({ title: on ? '已设为平台管理员' : '已取消', icon: 'success' });
        await this.load();
      } else {
        wx.showModal({ title: '设置失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (err) {
      wx.hideLoading();
      wx.showToast({ title: err.message || '网络异常', icon: 'none' });
    }
  },

  // ===== 成员权限设置（v1.5.97：公司创建者 = 公司管理员，统一管理成员权限档）=====
  // 档位与云端 setMemberPerm 对齐：访客（收回内部价）/ 工程商（可见成本价）/ 经销商（全品牌经销商价）。
  async openMemberPerm(e) {
    const openid = e.currentTarget.dataset.openid;
    const members = (this.data.company && this.data.company.members) || [];
    const m = members.find((x) => x.openid === openid);
    if (!m) return;
    // v1.6.11：平台管理员档（admin）成员和普通员工一样受公司管理（价目档可设、可降级、可提公司管理员）；
    // 不再有「转为普通档」这种取消后台身份的出口 —— 只是改档为访客/工程商/经销商，
    // 他的平台管理后台身份保留，价目授权按公司选的那一档写（云端 setMemberPerm 已按 admin 保留 role）。
    // 只有超管（平台所有者）不归公司管，超管本人也看不到「权限」按钮（模板已按 isSuper 隐藏）。
    if (m.isSuper) { wx.showToast({ title: '超级管理员不归公司管理', icon: 'none' }); return; }
    try {
      const res = await new Promise((resolve) => {
        wx.showActionSheet({
          itemList: ['访客（收回内部价）', '工程商（可见成本价）', '经销商（全品牌经销商价）'],
          success: (r) => resolve(r.tapIndex),
          fail: () => resolve(-1)
        });
      });
      if (res < 0) return;
      const tier = ['visitor', 'wholesaler', 'dealer'][res];
      const r2 = await callFunction('customers', { action: 'setMemberPerm', openid: openid, tier: tier });
      if (r2 && r2.success) {
        wx.showToast({ title: '权限已更新', icon: 'success' });
        await this.load();
      } else {
        wx.showModal({ title: '设置失败', content: (r2 && r2.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 移除成员（主账号）=====
  async doRemove(e) {
    const openid = e.currentTarget.dataset.openid;
    const r = await confirm({ title: '移除成员', content: '移除后该成员将无法查看本公司单据，需重新邀请才能加入。', confirmText: '移除' });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'removeMember', openid: openid });
      if (res && res.success) { wx.showToast({ title: '已移除', icon: 'success' }); await this.load(); }
      else wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 退出公司 =====
  async doLeave() {
    const r = await confirm({ title: '退出公司', content: '退出后你将无法查看本公司单据，需重新加入。', confirmText: '退出' });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'leaveCompany' });
      if (res && res.success) {
        wx.showToast({ title: res.transferred ? '已移交并退出' : '已退出', icon: 'success' });
        await this.load();
      } else {
        wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
      }
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 接受 / 拒绝发给本人的邀请 =====
  async doAccept(e) {
    const id = e.currentTarget.dataset.id;
    const cur = this.data.company;
    // v1.6.147：任何已有公司的人接受邀请 → 原公司自动注销，以员工身份加入对方公司
    if (cur) {
      const invite = (this.data.receivedInvites || []).find(function (x) { return x.id === id; }) || {};
      const oldName = invite.oldCompanyName || cur.company || '当前公司';
      const r = await confirm({
        title: '加入新公司',
        content: '接受后，你当前的「' + oldName + '」将自动注销，你以员工身份加入对方公司。',
        confirmText: '接受并加入'
      });
      if (!r.ok) return;
    }
    try {
      const res = await callFunction('customers', { action: 'acceptInvite', id: id });
      if (res && res.success) {
        wx.showToast({ title: res.dissolved ? '原公司已自动注销，已加入新公司' : '已加入', icon: 'none' });
        await this.load();
      } else wx.showModal({ title: '加入失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },
  async doDecline(e) {
    const id = e.currentTarget.dataset.id;
    try {
      const res = await callFunction('customers', { action: 'declineInvite', id: id });
      if (res && res.success) { wx.showToast({ title: '已拒绝', icon: 'none' }); await this.load(); }
      else wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // ===== 通过分享码申请加入 =====
  async joinByCode(code) {
    this.setData({ busy: true });
    try {
      const res = await callFunction('customers', { action: 'joinByCode', code: code });
      if (res && res.success) {
        // v1.5.155：自行注册公司的主账号申请加入 → 批准时自动解散原公司，以员工身份加入
        const tip = res.willDissolve
          ? '已向「' + (res.companyName || '该公司') + '」发送加入申请，批准后「' + (res.dissolveName || '当前公司') + '」将自动解散，你以员工身份加入'
          : '已向「' + (res.companyName || '该公司') + '」发送加入申请，等待管理员批准';
        this.setData({ pendingCode: tip });
        await this.load();
      } else {
        this.setData({ pendingCode: '' });
        wx.showModal({ title: '申请失败', content: (res && res.errMsg) || '邀请码无效', showCancel: false });
      }
    } catch (e) {
      this.setData({ pendingCode: '' });
      wx.showToast({ title: e.message || '网络异常', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  // ===== 删除待处理邀请（主账号）=====
  async doDeleteInvite(e) {
    const id = e.currentTarget.dataset.id;
    const r = await confirm({ title: '删除邀请', content: '删除后该邀请码 / 邀请失效，对方将无法再用它加入公司。', confirmText: '删除' });
    if (!r.ok) return;
    try {
      const res = await callFunction('customers', { action: 'deleteInvite', id: id });
      if (res && res.success) { wx.showToast({ title: '已删除', icon: 'success' }); await this.load(); }
      else wx.showModal({ title: '删除失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
    } catch (err) { wx.showToast({ title: err.message || '网络异常', icon: 'none' }); }
  },

  // 分享：把本公司邀请码分享给微信好友，对方点开即申请加入
  onShareAppMessage() {
    const code = this.data.inviteCode;
    if (code) {
      return {
        title: '邀请你加入「' + (this.data.company && this.data.company.company || '我们的公司') + '」',
        path: '/pages/company/company?code=' + code,
        imageUrl: INVITE_COVER
      };
    }
    return { title: '数通&布线订单报价 · 公司协作', path: '/pages/index/index', imageUrl: INVITE_COVER };
  }
}));
