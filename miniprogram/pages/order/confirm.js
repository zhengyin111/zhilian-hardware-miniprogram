const { createOrder } = require('./services/order');
const { decorateCartItem, syncCartBadge } = require('../../utils/cart');
const { callFunction } = require('../../utils/cloud');

// 本地演示订单号（云函数未部署时的兜底）：BJ + 年月日 + 4 位随机，沿用 BJ 年月日格式
function pad2(n) { return String(n).padStart(2, '0'); }
function genOrderNo() {
  const now = new Date();
  const dateStr = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const seq = String(Math.floor(Math.random() * 9000) + 1000);
  return 'BJ' + dateStr + seq;
}

const { shareCard, timelineCard } = require('../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 下单', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 下单' });
  },

  data: {
    items: [],
    total: 0,
    mode: 'cart',
    submitting: false,
    // ── 收货地址 ──
    addrList: [],        // 地址簿原始列表（代客=客户的，本人=自己的）
    addrRows: [],        // 弹层里实际渲染的行（档案虚拟行 + 过滤后的地址簿）
    addrKw: '',          // 搜索关键词（联系人 / 手机号 / 地址）
    showAddr: false,     // 地址选择弹层
    addrForm: false,     // 弹层内的新增表单
    addrDraft: { name: '', phone: '', address: '' },
    addrSaving: false,
    shipTo: null,        // 本次下单使用的地址（快照随订单提交）
    // ── 管理员代客开单 ──
    forCustomer: null,   // { customerId, company, name, phone, address, erpBtypeid, openid, title }
    // ── 订单备注（需求①：用户/管理员开单可填，随订单落库并注入 ERP 单据+推送）──
    remark: ''
  },

  onLoad(options) {
    const mode = options.mode || 'cart';
    let raw = [];
    if (mode === 'buynow') {
      const it = wx.getStorageSync('buyNow');
      raw = it ? [it] : [];
    } else {
      raw = wx.getStorageSync('cart') || [];
    }
    // 管理员代客开单：从客户管理页发起时留下的上下文（快照），购物车/确认页都显示
    const adminFor = wx.getStorageSync('adminFor') || null;
    // 装饰出三档价与下单价（最低价），展示与下单口径一致
    const items = raw.map(decorateCartItem);
    const total = items.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
    this.setData({ items, total, mode, forCustomer: adminFor });
  },

  onShow() { this.loadAddresses(); },

  // ── 收货地址 ──
  // 🚨 口径（v1.0.103）：默认地址一律取**下单对象自己的地址**，拿不到就留空。
  //   · 代客开单 → 客户档案地址 → 客户地址簿里的默认地址 → 空。
  //     绝不能拿管理员本人的地址去开客户的单（旧逻辑默认取「我的默认地址」，会开错人）。
  //   · 自己下单 → 自己地址簿的默认地址 → 空。
  async loadAddresses() {
    const fc = this.data.forCustomer;
    try {
      if (fc) {
        // 客户地址簿（管理员代客读，云函数侧校验管理员身份）
        let list = [];
        if (fc.openid) {
          const r = await callFunction('addresses', { action: 'listFor', openid: fc.openid });
          if (r && r.success !== false) list = r.list || [];
        }
        // 已经手动选过就保持，否则按「档案地址 → 地址簿默认」挑一个
        let pick = this.data.shipTo || null;
        if (!pick && fc.address) {
          pick = { name: fc.name || '', phone: fc.phone || '', address: fc.address, fromCustomer: true, from: '客户档案' };
        }
        if (!pick && list.length) {
          const a = list.find(x => x.isDefault) || list[0];
          pick = { name: a.name || '', phone: a.phone || '', address: a.address || '', fromCustomer: true, from: '客户地址簿' };
        }
        this.setData({ addrList: list, shipTo: pick });
        this.rebuildAddrRows();
        return;
      }
      const res = await callFunction('addresses', { action: 'list' });
      if (!res || res.success === false) return;
      const list = res.list || [];
      let pick = null;
      if (list.length) {
        // 已有选择就保持；否则默认地址优先，没有默认取第一条
        pick = this.data.shipTo || list.find(a => a.isDefault) || list[0];
      }
      this.setData({ addrList: list, shipTo: pick });
      this.rebuildAddrRows();
    } catch (e) { /* 地址云函数不可用时不阻塞下单，shipTo 为空由服务端兼容 */ }
  },

  /* ================= 地址选择弹层 ================= */
  // 🚨 为什么不用 actionSheet：最多 6 项、不能搜索、放不下新增表单。地址是常用数据，
  //    用户要的是「搜一下就能选中」，所以改成半屏弹层：搜索 + 常用列表 + 新增。
  openAddrSheet() {
    this.rebuildAddrRows();
    this.setData({ showAddr: true, addrForm: false, addrKw: '' });
  },
  closeAddrSheet() { this.setData({ showAddr: false, addrForm: false }); },
  noop() {},

  onAddrKw(e) {
    this.setData({ addrKw: e.detail.value || '' });
    this.rebuildAddrRows();
  },
  clearAddrKw() {
    this.setData({ addrKw: '' });
    this.rebuildAddrRows();
  },

  // 行模型：代客时把「客户档案地址」作为固定首行，其余来自地址簿。
  // tag 用「默认 / 用过 N 次」体现常用度（云端 list 已按 默认→useCount→最近更新 排好）。
  rebuildAddrRows() {
    const kw = (this.data.addrKw || '').trim().toLowerCase();
    const fc = this.data.forCustomer;
    const rows = [];
    if (fc && fc.address) {
      rows.push({
        key: '__arch', name: fc.name || fc.company || '', phone: fc.phone || '',
        address: fc.address, tag: '客户档案', src: '客户档案'
      });
    }
    (this.data.addrList || []).forEach(function (a) {
      rows.push({
        key: a._id, name: a.name || '', phone: a.phone || '', address: a.address || '',
        tag: a.isDefault ? '默认' : (Number(a.useCount) > 0 ? '常用 · ' + a.useCount + '次' : ''),
        src: fc ? '客户地址簿' : '我的地址簿'
      });
    });
    const hit = kw ? rows.filter(function (r) {
      return ((r.name || '') + ' ' + (r.phone || '') + ' ' + (r.address || '')).toLowerCase().indexOf(kw) >= 0;
    }) : rows;
    this.setData({ addrRows: hit });
  },

  // 选中一条：立刻写入 shipTo 并给一句反馈（点完没反应是这类弹层最常见的投诉）
  chooseAddr(e) {
    const row = this.data.addrRows[Number(e.currentTarget.dataset.idx)];
    if (!row) return;
    this.setData({
      shipTo: { name: row.name || '', phone: row.phone || '', address: row.address || '', from: row.src || '' },
      showAddr: false, addrForm: false
    });
    wx.showToast({ title: '已选：' + (row.address || '').slice(0, 12), icon: 'none' });
  },

  openAddrForm() {
    const fc = this.data.forCustomer || {};
    const st = this.data.shipTo || {};
    this.setData({
      addrForm: true,
      addrDraft: {
        name: (st && st.name) || fc.name || fc.company || '',
        phone: (st && st.phone) || fc.phone || '',
        address: ''
      }
    });
  },
  cancelAddrForm() { this.setData({ addrForm: false }); },
  onAddrField(e) {
    this.setData({ ['addrDraft.' + e.currentTarget.dataset.field]: e.detail.value || '' });
  },

  // 保存进地址簿：代客 → 写客户名下（addFor，云函数校验管理员）；本人 → 写自己名下（add）
  async saveAddrToBook() {
    if (this.data.addrSaving) return;
    const d = this.data.addrDraft || {};
    const name = String(d.name || '').trim();
    const address = String(d.address || '').trim();
    const phone = String(d.phone || '').trim();
    if (!name) { wx.showToast({ title: '请填联系人', icon: 'none' }); return; }
    if (!address) { wx.showToast({ title: '请填收货地址', icon: 'none' }); return; }
    const fc = this.data.forCustomer;
    if (fc && !fc.openid) {
      // 手动客户（没注册账号）没有自己的地址簿，只能本次使用
      this.setData({
        shipTo: { name: name, phone: phone, address: address, from: '本次手填' },
        showAddr: false, addrForm: false
      });
      wx.showToast({ title: '该客户无账号，仅本单生效', icon: 'none' });
      return;
    }
    this.setData({ addrSaving: true });
    try {
      const payload = { action: fc ? 'addFor' : 'add', name: name, phone: phone, address: address };
      if (fc) payload.openid = fc.openid;
      const res = await callFunction('addresses', payload);
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      this.setData({
        shipTo: { name: name, phone: phone, address: address, from: fc ? '客户地址簿' : '我的地址簿' },
        addrForm: false
      });
      wx.showToast({ title: '已存入地址簿', icon: 'success' });
      await this.loadAddresses();      // 重新拉列表，让新地址马上出现在常用位
      this.setData({ showAddr: false });
    } catch (e) {
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ addrSaving: false });
    }
  },

  // 仅本单生效：不写进地址簿（临时收货点 / 一次性地址）
  useDraftOnce() {
    const d = this.data.addrDraft || {};
    const address = String(d.address || '').trim();
    if (!address) { wx.showToast({ title: '请填收货地址', icon: 'none' }); return; }
    this.setData({
      shipTo: {
        name: String(d.name || '').trim(), phone: String(d.phone || '').trim(),
        address: address, from: '本次手填'
      },
      showAddr: false, addrForm: false
    });
    wx.showToast({ title: '已用本次地址（不保存）', icon: 'none' });
  },

  clearShipTo() {
    this.setData({ shipTo: null, showAddr: false, addrForm: false });
    wx.showToast({ title: '已清空地址，本单不带地址', icon: 'none' });
  },

  // 备注输入（需求①）
  onRemark(e) {
    this.setData({ remark: e.detail.value || '' });
  },

  goAddressBook() {
    this.setData({ showAddr: false, addrForm: false });
    wx.navigateTo({ url: '/pages/mine/addresses' });
  },

  // 下单成功后自动留存：用过的地址自动进地址管理（去重按 联系人+地址）。
  // 代客 → 存到客户名下（客户以后自己下单也能选到）；本人 → 存到自己名下。
  // 静默执行：存不进去绝不能影响「下单已成功」这个结果。
  async rememberAddress(st) {
    try {
      if (!st || !st.address) return;
      const fc = this.data.forCustomer;
      if (fc && !fc.openid) return;   // 手动客户无地址簿可存
      const payload = { action: 'remember', name: st.name || '', phone: st.phone || '', address: st.address };
      if (fc) payload.openid = fc.openid;
      await callFunction('addresses', payload);
    } catch (e) { /* 留存失败不影响下单 */ }
  },

  // ── 提交前地址确认（用户端与代客开单同口径，每次下单都弹）──
  // 需求：下单必须确认一次地址，避免「默认地址没换」直接把货发到旧地址。
  // cancelText / confirmText 走 utils/modal，超 4 字会被自动截断（微信硬限制）。
  async confirmShipTo() {
    const { confirm } = require('../../utils/modal');
    const st = this.data.shipTo;
    const fc = this.data.forCustomer;
    if (st && st.address) {
      const r = await confirm({
        title: '确认收货地址',
        content: (fc ? '代客开单 · ' + (fc.company || fc.name || '') + '\n' : '') +
          '收货人：' + (st.name || '（未填）') + (st.phone ? '　' + st.phone : '') + '\n' +
          '地址：' + st.address + '\n' +
          (st.from ? '来源：' + st.from + '\n' : '') +
          '\n提交后地址随订单固定，改动需联系销售。',
        confirmText: '确认下单',
        cancelText: '改地址'
      });
      if (!r.ok) {
        wx.showToast({ title: r.raw ? ('弹窗失败：' + r.raw) : '已取消，请核对地址', icon: 'none' });
        return false;
      }
      return true;
    }
    const r2 = await confirm({
      title: '本次没有收货地址',
      content: (fc ? '该客户还没有收货地址。\n' : '你还没有填收货地址。\n') +
        '现在提交会生成一张不带地址的订单，发货前还得再找你确认一次。\n\n建议先点顶部地址条补一个再提交。',
      confirmText: '仍要下单',
      cancelText: '去填地址'
    });
    if (!r2.ok) {
      wx.showToast({ title: r2.raw ? ('弹窗失败：' + r2.raw) : '已取消，请先补地址', icon: 'none' });
      return false;
    }
    return true;
  },

  // ── 身份门禁：未获取微信名不允许下单 ─────────────────────────
  // 订单卡上的客户身份链是「备注名 → 工程商认证名 → 注册名（微信昵称）」，昵称是最后兜底。
  // 拿不到昵称 = 管理员在订单管理里认不出这张单属于谁，故下单前拦掉（云端 createOrder 同口径硬拦）。
  async ensureIdentity() {
    const app = getApp();
    let nick = (app && app.globalData && app.globalData.userInfo && app.globalData.userInfo.nickName) || '';
    // 本地没有（首次进入 / 登录态还没拉到）时主动拉一次最新资料，避免误拦老用户
    if (!nick && app && app.refreshProfile) {
      try {
        await app.refreshProfile();
        nick = (app.globalData.userInfo && app.globalData.userInfo.nickName) || '';
      } catch (e) { /* 拉不到就按「没有」处理，交给下面的引导 */ }
    }
    if (nick) return true;
    this.gotoProfile('未获取到微信昵称，暂时无法下单。请到「我的 → 编辑资料」填写微信昵称后再试。');
    return false;
  },

  gotoProfile(msg) {
    const { confirm } = require('../../utils/modal');
    confirm({
      title: '需先填昵称',
      content: msg,
      confirmText: '去填写',
      cancelText: '取消'
    }).then(function (r) {
      if (r && r.ok) wx.navigateTo({ url: '/pages/mine/edit' });
    });
  },

  async onSubmit() {
    if (this.data.submitting) return;
    if (!this.data.items.length) return;
    // 🚨 闸门必须在下任何 await **之前**就落下：原来它在 ensureIdentity() 与
    //    confirmShipTo() 两个 await 之后才 setData({submitting:true})，于是连点两下
    //    （或网络慢时手抖多点）会双双通过开头的判断、各自走完流程 → 一次下单落两张单。
    this.setData({ submitting: true });
    const identified = await this.ensureIdentity();
    if (!identified) { this.setData({ submitting: false }); return; }
    // 每次下单都先确认一次地址（含用户端），取消则不提交
    const addrOk = await this.confirmShipTo();
    if (!addrOk) { this.setData({ submitting: false }); return; }
    const st = this.data.shipTo;
    const payload = {
      items: this.data.items,
      shipTo: st ? { name: st.name, phone: st.phone, address: st.address } : null,
      remark: String(this.data.remark || '').slice(0, 200)
    };
    if (this.data.forCustomer) payload.forCustomer = this.data.forCustomer;
    let orderId = '';
    let orderNo = '';
    try {
      const res = await createOrder(payload);
      // ⚠️ 云函数返回 { success:false } 不走 fail 回调 —— 必须显式判断，
      // 否则会带着空 orderId 跳「下单成功」页，表现为「下完单查不到」。
      if (!res || res.success === false) {
        const msg = (res && res.errMsg) || '下单失败';
        this.setData({ submitting: false });
        // 身份门禁不能被本地演示单绕过：没昵称就必须先去填
        if (res && res.needProfile) { this.gotoProfile(msg); return; }
        throw new Error(msg);
      }
      orderId = (res && res.orderId) || '';
      orderNo = (res && res.orderNo) || orderId;
      // 用过的地址自动进地址管理（去重 + 计次），下次下单排在常用位
      await this.rememberAddress(st);
    } catch (e) {
      // 云函数未部署时，本地生成演示订单，保证下单链路可跑通。
      // ⚠️ 只有「云函数本身不可用」才兜底 —— 业务失败（身份门禁 / 商品不存在 / 写库失败）
      // 绝不能造一张本地假单，否则用户看到成功页、云端与订单管理里却查不到，且门禁被绕过。
      const msg = (e && e.message) || String(e || '');
      const notDeployed = !!e && (e.errCode === -501000 || /未部署|FUNCTION_NOT_FOUND|FunctionName/i.test(msg));
      if (!notDeployed) {
        this.setData({ submitting: false });
        wx.showModal({ title: '下单失败', content: msg || '下单失败', showCancel: false });
        return;
      }
      const no = genOrderNo();
      orderId = no;
      orderNo = no;
      const local = wx.getStorageSync('localOrders') || [];
      local.unshift({ orderId: no, orderNo: no, items: this.data.items, total: this.data.total, status: 'pending', createdAt: Date.now(), shipTo: payload.shipTo, forCustomer: payload.forCustomer || null, remark: payload.remark || '' });
      wx.setStorageSync('localOrders', local);
    }
    if (this.data.mode === 'cart') { wx.removeStorageSync('cart'); syncCartBadge(); }
    wx.removeStorageSync('buyNow');
    // 代客开单上下文用完即清：否则管理员之后自己买东西也会被记到客户头上
    wx.removeStorageSync('adminFor');
    // 报价单编辑态提交：购物车内容就是这张报价单的最新内容，订单落库后把它标记为
    // 已转订单——否则它永远停在「待提交」，列表内容与真实订单脱节。旁路失败不阻塞成功流。
    const qe = wx.getStorageSync('quoteEdit');
    if (qe && qe.id) {
      wx.removeStorageSync('quoteEdit');
      if (!qe.ordered) {
        callFunction('quotation', { action: 'markOrdered', id: qe.id, orderId: orderId, orderNo: orderNo })
          .catch(function () {});
      }
    }
    this.requestSubscribe();
    wx.redirectTo({ url: '/pages/order/success?orderId=' + orderId + '&orderNo=' + orderNo });
  },

  // 订阅消息：需在公众平台申请模板后，把模板 ID 填入 tmplIds
  // 参考：https://developers.weixin.qq.com/miniprogram/dev/api/open-api/subscribe-message/wx.requestSubscribeMessage.html
  requestSubscribe() {
    if (typeof wx.requestSubscribeMessage === 'function') {
      wx.requestSubscribeMessage({
        tmplIds: [], // TODO: 填入「订单创建通知」模板 ID
        success: () => {},
        fail: () => {}
      });
    }
  }
});
