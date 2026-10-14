// pages/admin/notify.js
// 管理员通知设置：企业微信群机器人（主力）+ 微信订阅消息（一次性兜底）。
const { notifyGet, notifySave, notifySubscribe, notifyTest } = require('./services/notify');
const { isAdmin } = require('../../utils/auth');

function failMsg(e, fallback) {
  return String((e && e.message) || e || fallback);
}

// 云函数偶发长时间不返回（冷启动 / 出网被限），加一层超时兜底，
// 避免按钮一直转圈、用户以为「点了没反应」。
// 不用 Promise.finally：部分旧基础库不支持，这里显式收尾保证兼容
function withTimeout(p, ms, msg) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([p, guard]).then(
    (v) => { if (timer) clearTimeout(timer); return v; },
    (e) => { if (timer) clearTimeout(timer); throw e; }
  );
}

const { shareCard, timelineCard } = require('../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    isAdmin: false,
    wecomWebhook: '',
    wecomSaved: false,
    webhookTail: '',
    tmplId: '',
    tmplSaved: false,
    miniprogramState: 'trial',
    myQuota: 0,
    saving: false,
    testing: false,
    testResult: ''
  },

  onShow() {
    this.setData({ isAdmin: isAdmin() });
    if (isAdmin()) this.load();
  },

  async load() {
    try {
      const res = await notifyGet();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');
      this.setData({
        wecomWebhook: res.wecomWebhook || '',
        // 回读到的「已存库」状态：用于确认保存是否真的落库，避免以为存了其实没存
        wecomSaved: !!res.wecomSaved,
        webhookTail: res.webhookTail || '',
        tmplId: res.tmplId || '',
        tmplSaved: !!res.tmplSaved,
        miniprogramState: res.miniprogramState || 'trial',
        myQuota: res.myQuota || 0
      });
    } catch (e) {
      wx.showModal({ title: '读取通知配置失败', content: failMsg(e, '未知错误'), showCancel: false });
    }
  },

  onWebhook(e) { this.setData({ wecomWebhook: e.detail.value }); },
  onTmpl(e) { this.setData({ tmplId: e.detail.value }); },

  setState(e) {
    this.setData({ miniprogramState: e.currentTarget.dataset.value }, () => this.saveState());
  },

  async saveState() {
    try {
      const res = await notifySave({ miniprogramState: this.data.miniprogramState });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
    } catch (e) {
      wx.showModal({ title: '保存失败', content: failMsg(e, '未知错误'), showCancel: false });
    }
  },

  async saveWecom() {
    const hook = (this.data.wecomWebhook || '').trim();
    if (hook && hook.indexOf('https://qyapi.weixin.qq.com') !== 0) {
      wx.showModal({
        title: '地址看起来不对',
        content: '企微「消息推送」（原群机器人）的 Webhook 应以 https://qyapi.weixin.qq.com 开头。请回到群聊 → 右上角「…」→ 消息推送 → 对应机器人 → 重新复制完整地址。',
        showCancel: false
      });
      return;
    }
    this.setData({ saving: true });
    try {
      const res = await notifySave({ wecomWebhook: hook });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      // 云函数写入后已立即回读并返回 saved，据此判定是否真的落库
      const saved = !!(res.saved && res.saved.wecom);
      if (saved) await this.load();
      if (hook && !saved) {
        wx.showModal({
          title: '保存未生效',
          content: '云函数已执行，但写入后回读仍为空。请退出本页面重进一次再试（本版已改用「先读后整体覆盖写」，不会再出现写了 0 行的情况）。若反复如此，请把云开发控制台 → config 集合里的 notify 文档截图发我。',
          showCancel: false
        });
      } else {
        wx.showToast({ title: hook ? '已保存并启用' : '已关闭', icon: 'success' });
      }
    } catch (e) {
      wx.showModal({ title: '保存失败', content: failMsg(e, '未知错误'), showCancel: false });
    } finally {
      this.setData({ saving: false });
    }
  },

  async saveTmpl() {
    this.setData({ saving: true });
    try {
      const res = await notifySave({ tmplId: (this.data.tmplId || '').trim() });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      const ok = !!(res.saved && res.saved.tmpl);
      if (ok) await this.load();
      wx.showToast({ title: ok ? '已保存' : '保存未生效', icon: ok ? 'success' : 'none' });
    } catch (e) {
      wx.showModal({ title: '保存失败', content: failMsg(e, '未知错误'), showCancel: false });
    } finally {
      this.setData({ saving: false });
    }
  },

  // 一次性订阅：点一次授权换一条下发额度
  openSubscribe() {
    const tmplId = (this.data.tmplId || '').trim();
    if (!tmplId) {
      wx.showModal({
        title: '请先填模板 ID',
        content: '公众平台 → 订阅消息 → 我的模板 → 添加模板后，把模板 ID 填到上面并保存。',
        showCancel: false
      });
      return;
    }
    wx.requestSubscribeMessage({
      tmplIds: [tmplId],
      success: async (res) => {
        const st = res && res[tmplId];
        if (st !== 'accept') {
          wx.showModal({
            title: '未开启提醒',
            content: '需要在弹窗里点「允许」才能收到微信通知（当前：' + (st || res.errMsg || '已拒绝') + '）。',
            showCancel: false
          });
          return;
        }
        try {
          const r = await notifySubscribe();
          if (!r || r.success === false) throw new Error((r && r.errMsg) || '登记失败');
          this.setData({ myQuota: r.quota || 0 });
          wx.showToast({ title: '已开启，可收 ' + (r.quota || 0) + ' 条', icon: 'none' });
        } catch (e) {
          wx.showModal({ title: '开启失败', content: failMsg(e, '未知错误'), showCancel: false });
        }
      },
      fail: (err) => {
        wx.showModal({
          title: '订阅失败',
          content: failMsg(err, '未知错误') + '\n常见原因：模板 ID 无效，或该模板未添加到「我的模板」。',
          showCancel: false
        });
      }
    });
  },

  async testPush() {
    this.setData({ testing: true, testResult: '' });
    wx.showLoading({ title: '发送中…', mask: true });
    try {
      const res = await withTimeout(
        notifyTest(''),
        25000,
        '云函数 25 秒未返回。多为云函数冷启动或出网被限制，请稍等 10 秒后重试一次。'
      );
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '测试失败');
      // 结果在 JS 里拼好再绑定：WXML 不支持 join 这类方法调用
      const lines = [];
      if (res.wecom) lines.push('企业微信：' + (res.wecom.ok ? '已送达 ✅' : res.wecom.msg));
      if (res.subscribe) lines.push('微信订阅：' + (res.subscribe.ok ? '已送达 ✅ ' + res.subscribe.msg : res.subscribe.msg));
      if (res.usedWebhookTail) lines.push('本次使用的地址尾号：…' + res.usedWebhookTail);
      if (!lines.length) lines.push('没有可测试的通道，请先配置 Webhook 或模板 ID');
      const text = lines.join('\n');
      this.setData({ testResult: text });
      // 弹窗展示，确保一定被看到（页面内文字块太容易被忽略）
      wx.showModal({
        title: '测试结果',
        content: text,
        showCancel: false,
        confirmText: '知道了'
      });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '测试失败', content: failMsg(e, '未知错误'), showCancel: false });
    } finally {
      this.setData({ testing: false });
    }
  }
});
