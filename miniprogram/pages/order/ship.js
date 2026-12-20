const { themed } = require('../../utils/theme');
// pages/order/ship.js
// 管理员发货 / 重新发货（同页编辑模式）：
// - 待发货：填写发货单照片 + 物流单号 → 确认发货
// - 已发货：回填已有照片与单号，可重新选择照片 / 修改单号后再次发货（覆盖更新）
const { getOrder, uploadShipImage, shipOrder } = require('./services/order');
const { copyOnPage, retryOnPage } = require('../../utils/clipboard');

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 发货', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 发货' });
  },

  data: {
    orderId: '',
    orderNo: '',
    admin: false,
    shipped: false,        // 当前订单是否已发货（决定按钮文案与提示）
    shippingNo: '',
    previewUrl: '',        // 当前展示的照片（已有链接或新选临时路径）
    newImagePath: '',      // 重新选择后的本地临时路径（空表示沿用原有照片）
    existingFileID: '',    // 原有照片云文件 ID
    submitting: false,
    // 收货信息：发货时必须能直接看到发到哪、发给谁，并能一键复制去填物流单
    shipTo: null,
    // 复制兜底（剪贴板真失败时才出现，且已自动全选）
    copyText: '',
    copyLen: 0,        // 文本长度：WXML 不能调 .length，全选范围得在 JS 里算好
    copyFocus: false,
    copyFix: '',       // 「怎么办」：如后台未声明剪贴板时给管理员的修复路径
    copyErr: '',
    showCopy: false
  },

  onLoad(options) {
    const orderId = options.orderId || '';
    const orderNo = options.orderNo || orderId || '';
    const admin = options.admin === '1';
    this.setData({ orderId, orderNo, admin });
    wx.setNavigationBarTitle({ title: admin ? (options.mode === 'edit' ? '重新发货' : '发货') : '订单详情' });
    this.loadOrder();
  },

  async loadOrder() {
    const order = await getOrder(this.data.orderId);
    if (!order) return;
    const shipped = order.status === 'shipped';
    // 优先用服务端生成的临时链接；本地回退时可能为 fileID 直连
    const previewUrl = (order.shipImageUrl || order.shipImage || '');
    this.setData({
      shipped,
      shippingNo: order.shippingNo || '',
      existingFileID: order.shipImage || '',
      previewUrl,
      // 收货信息：下单时确认过的地址快照（代客单＝客户地址，本人单＝自己的地址）。
      // 老单 / 下单时留空 → 回落到客户档案里的地址，发货页不至于一片空白只能翻回去手抄。
      shipTo: order.shipTo || (order.customerAddress ? {
        name: order.customerContact || '',
        phone: order.customerPhone || '',
        address: order.customerAddress,
        from: '客户档案'
      } : null)
    });
  },

  // 一键复制收货地址：复制出来是「联系人 手机号 ⏎ 详细地址」，
  // 直接粘到物流下单页 / 发快递的聊天框就能用，不用再手打一遍长地址。
  // 走统一剪贴板入口：真机上的瞬时失败与隐私未授权都会自动重试/弹授权。
  async copyShipTo() {
    const s = this.data.shipTo || {};
    const lines = [];
    const l1 = [s.name, s.phone].filter(function (x) { return !!x; }).join(' ');
    if (l1) lines.push(l1);
    if (s.address) lines.push(String(s.address).trim());
    if (!lines.length) {
      wx.showToast({ title: '这张单没有收货地址', icon: 'none' });
      return;
    }
    await copyOnPage(this, lines.join('\n'), '已复制地址');
  },
  retryCopy() { retryOnPage(this); },
  closeCopy() { this.setData({ showCopy: false, copyFocus: false }); },
  // 浮层用可编辑 textarea（只有它支持自动全选）。失焦时把 value 拉回原始文本，
  // 保证「再试一次」复制的还是正确内容，不受用户误改动影响。
  restoreCopy() { this.setData({ copyText: this.data.copyText, copyFocus: false }); },
  noop() {},

  onShipNoInput(e) {
    this.setData({ shippingNo: e.detail.value });
  },

  // 未发货（无照片）时点击图片区直接唤起拍照/选图；已有照片则预览大图
  onUploadTap() {
    if (this.data.previewUrl) this.previewImage();
    else this.chooseImage();
  },

  chooseImage() {
    // wx.chooseMedia 需基础库 >= 2.10.0
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      success: (res) => {
        const p = res.tempFiles[0].tempFilePath;
        this.setData({ newImagePath: p, previewUrl: p });
      }
    });
  },

  previewImage() {
    if (!this.data.previewUrl) {
      wx.showToast({ title: '还没有照片', icon: 'none' });
      return;
    }
    wx.previewImage({ urls: [this.data.previewUrl], current: this.data.previewUrl });
  },

  async onSubmit() {
    if (!this.data.admin) return;
    const { newImagePath, existingFileID } = this.data;
    if (!newImagePath && !existingFileID) {
      wx.showToast({ title: '请拍照 / 上传发货单', icon: 'none' });
      return;
    }
    if (this.data.submitting) return;
    this.setData({ submitting: true });
    try {
      // 重新选择则上传新图，否则沿用原有云文件 ID（再次发货保留照片）
      const fileID = newImagePath ? await uploadShipImage(newImagePath) : existingFileID;
      // 🚨 必须检查返回值：云函数现在会因「非管理员 / 订单不存在 / 写入未生效」返回
      //    success:false 且**不抛错**（callFunction 只 resolve 结果）。
      //    不判就会在真正失败时也弹「发货成功」，并把本地缓存改成已发货 —— 现场对不上账。
      const r = await shipOrder({ orderId: this.data.orderId, imageFileID: fileID, shippingNo: this.data.shippingNo });
      if (!r || r.success === false) throw new Error((r && r.errMsg) || '发货失败，请重试');
      // 同步本地演示订单状态
      const local = wx.getStorageSync('localOrders') || [];
      const idx = local.findIndex(o => o.orderId === this.data.orderId);
      if (idx >= 0) {
        local[idx].status = 'shipped';
        local[idx].shipImage = fileID;
        local[idx].shippingNo = this.data.shippingNo;
        wx.setStorageSync('localOrders', local);
      }
      wx.showToast({ title: this.data.shipped ? '已更新发货信息' : '发货成功', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 1000);
    } catch (e) {
      // 把云函数给的人话原样带出来（如「无权限（仅管理员）」「订单不存在或未发生变更」），
      // 统一糊成「操作失败」会让管理员完全不知道下一步该做什么
      wx.showToast({ title: String((e && e.message) || '操作失败，请重试').slice(0, 40), icon: 'none' });
      this.setData({ submitting: false });
    }
  }
}));
