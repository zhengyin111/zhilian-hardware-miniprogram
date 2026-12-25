const { themed } = require('../../utils/theme');
// pages/admin/erp.js
// ERP 对接（管家婆云辉煌）：直连设置。

const {
  erpOverview,
  erpApiGetConfig, erpApiSaveConfig, erpApiTest, erpApiDiag, erpApiAccounts,
  driveJob
} = require('../../services/erp');
const { isAdmin, isSuper, isCompanyStaff, isCompanyAdmin } = require('../../utils/auth');

function failMsg(e, fallback) {
  return String((e && e.message) || e || fallback);
}

function withTimeout(p, ms, msg) {
  let timer = null;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(msg)), ms); });
  return Promise.race([p, guard]).then(
    (v) => { if (timer) clearTimeout(timer); return v; },
    (e) => { if (timer) clearTimeout(timer); throw e; }
  );
}

const { shareCard, timelineCard } = require('../../utils/share');

Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    isAdmin: false,
    loading: true,

    // 直连 ERP（管家婆云辉煌）
    company: '',
    user: '',
    password: '',
    dbName: '',
    apiKtypeid: '00001',
    apiEtypeid: '',      // 仅回传已保存值（手动指定入口已删，开单经手人默认走 ERP 客户档案）
    apiEtypeName: '',
    apiBillPrefix: '',   // 同上：仅回传已保存值

    autoPush: false,
    apiEnabled: false,
    hasPassword: false,
    isPlatform: true,    // 平台管理员 = 可改账套与全局参数；公司管理员只配「我的 ERP 账号」
    personal: false,     // 本人已配置个人 ERP 账号
    testing: false,
    testLog: '',

    stats: { custCount: 0, goodsCount: 0 }
  },

  // v1.8.64：进页许可 = 平台管理员 或 公司管理员（公司管理员只显示「我的 ERP 账号」形态）
  _canEnter() { return isAdmin() || isCompanyAdmin(); },
  onLoad() {
    this.setData({ isAdmin: this._canEnter() });
  },

  onShow() {
    // 兜底：历史版本可能把 showLoading 漏在原地，那层 mask 盖在最上面，
    // 整个页面点哪都没反应（用户报的「对话框无法消除」）。每次进本页先收一次。
    wx.hideLoading();
    const canEnter = this._canEnter();
    this.setData({ isAdmin: canEnter });
    if (canEnter) this.loadAll();
  },

  onPullDownRefresh() {
    if (!this._canEnter()) { wx.stopPullDownRefresh(); return; }
    this.loadAll(() => wx.stopPullDownRefresh());
  },

  async loadAll(done) {
    this.setData({ loading: true });
    try {
      // 只读概览（映射条数 + 单据默认值）。
      const ov = await erpOverview();
      if (!ov || ov.success === false) throw new Error((ov && ov.errMsg) || '读取配置失败');
      const cfg = ov.config || {};
      this.setData({        stats: {
          custCount: ov.custCount || 0,
          goodsCount: ov.goodsCount || 0
        }
      });
      this.loadApiCfg();
    } catch (e) {
      wx.showModal({ title: '加载失败', content: failMsg(e, '未知错误'), showCancel: false });
    } finally {
      this.setData({ loading: false });
      if (done) done();
    }
  },

  /* ---------------- 直连 ERP ---------------- */

  async loadApiCfg() {
    try {
      const res = await erpApiGetConfig();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');
      const c = res.config || {};
      this.setData({
        company: c.company || '',
        user: c.user || '',
        dbName: c.dbName || '',
        apiKtypeid: c.ktypeid || '00001',
        apiEtypeid: c.etypeid || '',
        apiEtypeName: c.etypeName || '',
        apiBillPrefix: c.billPrefix || '',
        autoPush: !!c.autoPush,
        apiEnabled: !!c.enabled,
        hasPassword: !!c.hasPassword,
        personal: !!c.personal,
        // v1.5.165：全局账套形态只给「不是公司普通成员」的平台管理员。
        // 公司里的员工（即使账号在客户管理里被标成平台管理员档）一律按员工形态：
        // 只填自己的 ERP 账号，不露出「启用直连 / 下单自动开单」。
        // v1.6.11：全局账套形态只给超管（平台所有者）；普通平台管理员档员工按员工形态（只填自己的 ERP）
        isPlatform: isSuper() && !isCompanyStaff()
      });
    } catch (e) {
      // 直连是新增能力，读不到不打断整页
      console.error('[erp] 读取直连配置失败', e);
    }
  },

  onCompany(e) { this.setData({ company: e.detail.value }); },
  onUser(e) { this.setData({ user: e.detail.value }); },
  onPwd(e) { this.setData({ password: e.detail.value }); },
  onDbName(e) { this.setData({ dbName: e.detail.value }); },
  onApiKtype(e) { this.setData({ apiKtypeid: e.detail.value }); },
  onAutoPush(e) { this.setData({ autoPush: e.detail.value }); },
  onApiEnabled(e) { this.setData({ apiEnabled: e.detail.value }); },

  // 表单校验：只查必填。
  // ⚠️ 不要校验「数据库名不能等于公司名 / 不能含中文」——管家婆账套下拉框的
  // 显示文本(DbFullName)常就是公司名，和真正要填的编号(DbName)长得极像，
  // 照界面抄并不能断定填错，误拦只会让用户改到错的值。
  validateApiCfg() {
    // v1.5.99：公司管理员（个人账号模式）只填自己的账号密码；账套跟全局
    if (!this.data.isPlatform) {
      if (!this.data.user) { wx.showToast({ title: '请填写你的 ERP 用户名', icon: 'none' }); return false; }
      if (!this.data.password && !this.data.hasPassword) { wx.showToast({ title: '请填写你的 ERP 密码', icon: 'none' }); return false; }
      return true;
    }
    const db = (this.data.dbName || '').trim();
    const co = (this.data.company || '').trim();
    if (!co || !this.data.user || !db) {
      wx.showToast({ title: '公司/用户/数据库名必填', icon: 'none' });
      return false;
    }
    return true;
  },

  async saveApiCfg() {
    if (!this.validateApiCfg()) return;
    wx.showLoading({ title: '保存中…' });
    try {
      // v1.5.99：公司管理员 → personal 分支，只写 erpAccounts 里自己的 user/password
      if (!this.data.isPlatform) {
        const res2 = await erpApiSaveConfig({
          personal: true,
          user: this.data.user,
          password: this.data.password
        });
        wx.hideLoading();
        if (!res2 || res2.success === false) throw new Error((res2 && res2.errMsg) || '保存失败');
        wx.showToast({ title: '已保存我的账号', icon: 'success' });
        this.setData({ password: '' });
        await this.loadApiCfg();
        return;
      }
      const res = await erpApiSaveConfig({
        company: this.data.company,
        user: this.data.user,
        password: this.data.password,
        dbName: this.data.dbName,
        ktypeid: this.data.apiKtypeid,
        etypeid: this.data.apiEtypeid,
        etypeName: this.data.apiEtypeName,
        billPrefix: this.data.apiBillPrefix,
        autoPush: this.data.autoPush,
        enabled: this.data.apiEnabled
      });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      wx.showToast({ title: '已保存', icon: 'success' });
      this.setData({ password: '' });
      await this.loadApiCfg();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: failMsg(e, '未知错误'), showCancel: false });
    }
  },

  // 自动获取账套编号：管家婆账套下拉框「显示」公司名，但真正要填的是内部编号，
// 两者长得几乎一样，靠看界面抄容易抄错，所以让程序直接去问。
  async loadAccounts() {
    if (!this.data.isPlatform) { wx.showToast({ title: '账套由平台管理员配置', icon: 'none' }); return; }
    if (!this.data.company || !this.data.user) {
      wx.showToast({ title: '先填公司名称和用户名', icon: 'none' });
      return;
    }
    // 密码是 sha1 后存的，查询接口必须带明文→sha1 的结果；这里先保存再查
    wx.showLoading({ title: '查询账套中…' });
    try {
      const saved = await erpApiSaveConfig({
        company: this.data.company,
        user: this.data.user,
        password: this.data.password,
        dbName: this.data.dbName,
        ktypeid: this.data.apiKtypeid,
        etypeid: this.data.apiEtypeid,
        etypeName: this.data.apiEtypeName,
        billPrefix: this.data.apiBillPrefix,
        autoPush: this.data.autoPush,
        enabled: this.data.apiEnabled
      });
      wx.hideLoading();
      if (!saved || saved.success === false) throw new Error((saved && saved.errMsg) || '保存失败');
      const res = await erpApiAccounts();
      wx.hideLoading();
      if (!res || res.success === false) {
        wx.showModal({ title: '查询失败', content: (res && res.errMsg) || '查询失败', showCancel: false });
        return;
      }
      if (!res.list || !res.list.length) {
        wx.showModal({
          title: '没查到账套',
          content: '管家婆返回了空的账套列表。请确认公司名称、用户名、密码三项与登录框完全一致。',
          showCancel: false
        });
        return;
      }
      // 只有一个就直接填上；多个则让用户选
      if (res.list.length === 1) {
        const z = res.list[0];
        this.setData({ dbName: z.dbName });
        wx.showModal({
          title: '已自动填入账套',
          content: '账套「' + z.dbFullName + '」\n应填的编号：' + z.dbName + '\n\n已填好，点「保存」即可。',
          showCancel: false
        });
        return;
      }
      wx.showActionSheet({
        itemList: res.list.map((z) => z.dbFullName + '\n' + z.dbName),
        success: (r) => {
          const z = res.list[r.tapIndex];
          this.setData({ dbName: z.dbName });
          wx.showToast({ title: '已填入 ' + z.dbName, icon: 'none' });
        }
      });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '查询失败', content: failMsg(e, '未知错误'), showCancel: false });
    }
  },

  // 测试连接（v1.5.101：出网诊断与全链路测试合并为一个按钮）
  // ① 先确认云函数能不能出网到 ERP 服务器（不需要账号）；
  // ② 再走登录 → 建立会话 → 查商品 → 查客户 全链路。
  // 任一步失败，逐步日志都留在页面上，可一键复制发给技术。
  async testApi() {
    if (!this.validateApiCfg()) return;
    this.setData({ testing: true, testLog: '' });
    wx.showLoading({ title: '测试连接中…', mask: true });
    const lines = [];
    try {
      let diagFailed = false;
      try {
        const d = await withTimeout(erpApiDiag(), 40000, '云函数 40 秒未返回。');
        lines.push('【出网诊断】');
        ((d && d.log) || []).forEach((l) => lines.push(l));
        if (!d || d.success === false) diagFailed = true;
      } catch (e) {
        diagFailed = true;
        lines.push('【出网诊断】失败：' + failMsg(e, '未知错误'));
      }
      if (diagFailed) {
        wx.hideLoading();
        const text = '出网不通：云函数连不到 ERP 服务器，改账号密码没有意义。\n\n' + lines.join('\n');
        this.setData({ testLog: text });
        wx.showModal({ title: '连接失败', content: text, showCancel: false, confirmText: '知道了' });
        return;
      }
      const res = await withTimeout(erpApiTest(), 40000, '云函数 40 秒未返回，可能是 ERP 响应慢或账号被锁。');
      wx.hideLoading();
      if (res && res.goodsSample && res.goodsSample.length) {
        lines.push('商品示例：' + res.goodsSample.map((g) => g.code + '(' + g.ptypeid + ')').join('、'));
      }
      if (res && res.custSample && res.custSample.length) {
        lines.push('客户示例：' + res.custSample.map((c) => c.name + '(' + c.btypeid + ')').join('、'));
      }
      if (!res || res.success === false) {
        // 失败也要把逐步日志带回来——只显示一句报错等于没诊断
        const head = (res && res.errMsg) || '测试失败';
        const text = head + '\n\n' + lines.join('\n');
        this.setData({ testLog: text });
        // 账号被锁是风控问题，不是配置问题，标题必须说清楚否则用户会一直改配置
        wx.showModal({
          title: res && res.locked ? '账号已被锁定' : '连接失败',
          content: res && res.locked
            ? (head + '\n\n锁定期间请不要点测试，否则倒计时会被一次次重置。')
            : text,
          showCancel: false,
          confirmText: '知道了'
        });
        return;
      }
      const text = lines.join('\n') || '没有返回诊断信息';
      // 连接成功后顺带探测删除接口（原独立卡片合并进来，v1.5.103）：只读，
      // 列服务方法找「删除/作废/撤销」候选写进配置，撤销开单时优先试用。
      const probeLines = [];
      try {
        const out = await driveJob({ type: 'probe', maxSteps: 12, stepDelay: 250, onProgress: function () {} });
        const r = (out && out.result) || {};
        const methods = (out && out.ok && r.methods) || [];
        probeLines.push('【删除接口探测】');
        if (methods.length) {
          probeLines.push('找到 ' + methods.length + ' 个候选删除接口，已写入配置。');
          methods.forEach((m) => probeLines.push(m));
        } else if (out && out.ok) {
          probeLines.push('服务方法里没找到删除类接口，撤销开单仍用内置候选。');
        } else {
          probeLines.push('探测失败：' + ((out && out.errMsg) || '未知错误'));
        }
      } catch (e) {
        probeLines.push('【删除接口探测】失败：' + failMsg(e, '未知错误'));
      }
      this.setData({ testLog: text + '\n\n' + probeLines.join('\n') });
      wx.showModal({ title: '连接成功', content: text, showCancel: false, confirmText: '知道了' });
    } catch (e) {
      wx.hideLoading();
      const text = failMsg(e, '未知错误') + (lines.length ? '\n\n' + lines.join('\n') : '');
      this.setData({ testLog: text });
      wx.showModal({ title: '连接失败', content: text, showCancel: false });
    } finally {
      this.setData({ testing: false });
    }
  },

  // 失败/成功日志一键复制（v1.5.101）
  copyTestLog() {
    if (!this.data.testLog) return;
    wx.setClipboardData({ data: this.data.testLog });
  },

}));
