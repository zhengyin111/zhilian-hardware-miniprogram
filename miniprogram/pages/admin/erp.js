// pages/admin/erp.js
// ERP 对接（管家婆云辉煌）：直连设置。
//
// ⚠️ 订单同步与开单已迁到「订单管理」（pages/order/list + detail）：
// 管理员在订单详情里直接改价、设整单折扣、开单到 ERP、去发货。
// ⚠️ 商品映射（按型号对上管家婆商品编号）已合并到「商品管理 → 编辑商品」的 ERP 映射区，
//    避免两处都能配、口径打架；客户映射早就迁到了「客户与授权管理」页。本页只保留直连设置与诊断。
// 旧的「生成 Excel 导入表」备用通道已按需求下线，相关代码一并移除。
const {
  erpOverview,
  erpApiGetConfig, erpApiSaveConfig, erpApiTest, erpApiDiag, erpApiAccounts,
  erpApiSyncGoods, erpBackfillBindings, driveJob
} = require('../../services/erp');
const { isAdmin } = require('../../utils/auth');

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
Page({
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
    apiEtypeid: '',
    apiEtypeName: '',
    apiBillPrefix: '',
    autoPush: false,
    apiEnabled: false,
    hasPassword: false,
    testing: false,
    testLog: '',
    syncing: false,

    // 探测删除接口（只读，不动任何单据）：结果常驻页面，不靠弹窗
    probing: false,
    probeLevel: '',     // info | ok | warn | err
    probeMsg: '',
    probeLog: [],

    // 仓库名称 / 经手人姓名：仅在页面上回显备忘，实际开单口径在「直连设置」与订单详情里
    ktypeName: '',
    etypeName: '',
    billPrefix: '',
    remark: '',

    stats: { custCount: 0, goodsCount: 0 }
  },

  onLoad() {
    this.setData({ isAdmin: isAdmin() });
  },

  onShow() {
    this.setData({ isAdmin: isAdmin() });
    if (isAdmin()) this.loadAll();
  },

  onPullDownRefresh() {
    if (!isAdmin()) { wx.stopPullDownRefresh(); return; }
    this.loadAll(() => wx.stopPullDownRefresh());
  },

  async loadAll(done) {
    this.setData({ loading: true });
    try {
      // 只读概览（映射条数 + 单据默认值）。订单数据不再在这里取，已迁到订单管理页。
      const ov = await erpOverview();
      if (!ov || ov.success === false) throw new Error((ov && ov.errMsg) || '读取配置失败');
      const cfg = ov.config || {};
      this.setData({
        ktypeName: cfg.ktypeName || '',
        etypeName: cfg.etypeName || '',
        billPrefix: cfg.billPrefix || '',
        remark: cfg.remark || '',
        stats: {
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
        hasPassword: !!c.hasPassword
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
  onApiEtype(e) { this.setData({ apiEtypeid: e.detail.value }); },
  onApiEtypeName(e) { this.setData({ apiEtypeName: e.detail.value }); },
  onApiPrefix(e) { this.setData({ apiBillPrefix: e.detail.value }); },
  onAutoPush(e) { this.setData({ autoPush: e.detail.value }); },
  onApiEnabled(e) { this.setData({ apiEnabled: e.detail.value }); },

  // 表单校验：只查必填。
  // ⚠️ 不要校验「数据库名不能等于公司名 / 不能含中文」——管家婆账套下拉框的
  // 显示文本(DbFullName)常就是公司名，和真正要填的编号(DbName)长得极像，
  // 照界面抄并不能断定填错，误拦只会让用户改到错的值。
  validateApiCfg() {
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

  // 分步诊断：登录 → 建会话 → 查商品 → 查客户，一步不通就知道卡在哪
  async testApi() {
    if (!this.validateApiCfg()) return;
    this.setData({ testing: true, testLog: '' });
    wx.showLoading({ title: '连接测试中…', mask: true });
    try {
      const res = await withTimeout(erpApiTest(), 40000, '云函数 40 秒未返回，可能是云函数出网被限制或 ERP 响应慢。');
      wx.hideLoading();
      const lines = (res && res.log || []).slice();
      if (res && res.goodsSample && res.goodsSample.length) {
        lines.push('商品示例：' + res.goodsSample.map((g) => g.code + '(' + g.ptypeid + ')').join('、'));
      }
      if (res && res.custSample && res.custSample.length) {
        lines.push('客户示例：' + res.custSample.map((c) => c.name + '(' + c.btypeid + ')').join('、'));
      }
      if (!res || res.success === false) {
        // 失败也要把逐步日志带回来——只显示一句报错等于没诊断
        const head = (res && res.errMsg) || '测试失败';
        const lines2 = lines.length ? (head + '\n\n' + lines.join('\n')) : head;
        this.setData({ testLog: lines2 });
        // 账号被锁是风控问题，不是配置问题，标题必须说清楚否则用户会一直改配置
        wx.showModal({
          title: res && res.locked ? '账号已被锁定' : '连接失败',
          content: res && res.locked
            ? (head + '\n\n锁定期间请不要点测试，否则倒计时会被一次次重置。')
            : lines2,
          showCancel: false,
          confirmText: '知道了'
        });
        return;
      }
      const text = lines.join('\n') || '没有返回诊断信息';
      this.setData({ testLog: text });
      wx.showModal({ title: '连接测试', content: text, showCancel: false, confirmText: '知道了' });
    } catch (e) {
      wx.hideLoading();
      const text = failMsg(e, '未知错误');
      this.setData({ testLog: text });
      wx.showModal({ title: '连接失败', content: text, showCancel: false });
    } finally {
      this.setData({ testing: false });
    }
  },

  // 纯网络诊断：不需要账号，先确认「云函数到底能不能出网到 ERP」
  // 出网不通就别再折腾账号密码了，这是两件事。
  async diagApi() {
    this.setData({ testing: true });
    wx.showLoading({ title: '检测云函数出网…', mask: true });
    try {
      const res = await withTimeout(erpApiDiag(), 40000, '云函数 40 秒未返回。');
      wx.hideLoading();
      const lines = (res && res.log) || [];
      const text = lines.join('\n') || '没有返回诊断信息';
      this.setData({ testLog: text });
      wx.showModal({
        title: '云函数出网诊断', content: text, showCancel: false, confirmText: '知道了'
      });
    } catch (e) {
      wx.hideLoading();
      const text = failMsg(e, '未知错误');
      this.setData({ testLog: text });
      wx.showModal({ title: '诊断失败', content: text, showCancel: false });
    } finally {
      this.setData({ testing: false });
    }
  },

  // 一键把产品库型号换成 ERP 的真实 ptypeid
  async syncGoods() {
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '同步商品编号',
        content: '会逐个型号去 ERP 查询并写入内部商品 ID（ptypeid）。型号多时耗时较长（每次最多 60 个）。开始同步？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) return;
    this.setData({ syncing: true });
    wx.showLoading({ title: '同步中…', mask: true });
    try {
      const res = await withTimeout(erpApiSyncGoods(60), 55000, '同步超时（55 秒）。请再点一次，会继续同步剩下的型号。');
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '同步失败');
      const text = '成功 ' + (res.done || 0) + ' 个，失败 ' + (res.failed || 0) + ' 个'
        + (res.fails && res.fails.length ? '\nERP 查不到：' + res.fails.join('、') : '');
      wx.showModal({ title: '同步完成', content: text, showCancel: false });
      this.loadGoods();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '同步失败', content: failMsg(e, '未知错误'), showCancel: false });
    } finally {
      this.setData({ syncing: false });
    }
  },

  // 存量补写：把「客户档案 ERP 绑定」与「erpCustomers 映射」两张表对齐。
  // 只补「一边有、另一边缺」的史前数据（先绑 ERP 再合并注册用户，旧逻辑没同步），
  // 绝不覆盖「两边都有但不一致」的冲突。先 dryRun 预览，确认后再真写。
  async backfillBindings() {
    wx.showLoading({ title: '扫描中…', mask: true });
    let prev = null;
    try {
      prev = await erpBackfillBindings(true);
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '扫描失败', content: failMsg(e, '未知错误'), showCancel: false });
      return;
    }
    wx.hideLoading();
    if (!prev || prev.success === false) {
      wx.showModal({ title: '扫描失败', content: (prev && prev.errMsg) || '未知错误', showCancel: false });
      return;
    }
    const lines = [];
    lines.push('扫描客户档案 ' + (prev.scanned || 0) + ' 条');
    lines.push('· 需补写映射（档案→erpCustomers）：' + (prev.toMap || 0) + ' 条');
    lines.push('· 需补写档案（映射→客户档案）：' + (prev.toArchive || 0) + ' 条');
    lines.push('· 两边都有但不一致（不处理，交人工）：' + (prev.conflicts || 0) + ' 条');
    if (prev.noLink) lines.push('· 档案有绑定但无关联用户（跳过）：' + prev.noLink + ' 条');
    const doIt = await new Promise((resolve) => {
      wx.showModal({
        title: 'ERP 绑定补写预览',
        content: lines.join('\n') + '\n\n确认后只补缺的一边、绝不覆盖冲突。',
        confirmText: '确认执行',
        cancelText: '取消'
      }, (r) => resolve(!!r.confirm));
    });
    if (!doIt) return;

    wx.showLoading({ title: '补写中…', mask: true });
    let res = null;
    try {
      res = await withTimeout(erpBackfillBindings(false), 55000, '补写超时，可再点一次继续（已写的不会重复写）');
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '补写未完成', content: failMsg(e, '未知错误') + '\n已写部分不会重复，可再点一次继续。', showCancel: false });
      return;
    }
    wx.hideLoading();
    if (!res || res.success === false) {
      wx.showModal({ title: '补写失败', content: (res && res.errMsg) || '未知错误', showCancel: false });
      return;
    }
    const out = [];
    out.push('已补写映射 ' + (res.writtenMap || 0) + ' 条、档案 ' + (res.writtenArchive || 0) + ' 条');
    if (res.failed) out.push('失败 ' + res.failed + ' 条');
    out.push('仍缺（应已为 0）：' + (res.residualMissing || 0));
    if (res.residualConflict) out.push('仍不一致（交人工）：' + res.residualConflict);
    out.push('冲突未处理：' + (res.conflicts || 0));
    wx.showModal({ title: '补写完成', content: out.join('\n'), showCancel: false });
  },

  /* ---------------- 商品映射（已迁到「商品管理 → 编辑商品 → ERP 映射」） ---------------- */
  // 本页不再承载逐型号的商品映射配置，避免与编辑商品页重复、口径打架。

  // 探测 ERP 真实删除接口（只读）：去管家婆列服务方法清单，找带「删除/作废/撤销」的接口名，
  // 写进 config.deleteCandidates，下次撤销开单会优先试它们。全程只读，一次删除请求都不发。
  // 🚩 与订单详情页的 probeErpDelete 共用云端 type=probe 任务；这里作为全局入口更顺手——
  //    探测账号级别配置，不需要先打开某张具体订单。
  async probeDeleteApi() {
    if (this.data.probing) return;
    // 探测要带真账号去建会话，没配齐就别白跑
    if (!this.data.company || !this.data.user || !this.data.dbName) {
      wx.showToast({ title: '请先填好公司/用户/账套并保存', icon: 'none' });
      return;
    }
    const self = this;
    this.setData({
      probing: true,
      probeLevel: 'info',
      probeMsg: '正在探测 ERP 删除接口（只读，不会删除任何单据）…',
      probeLog: []
    });
    let out = null;
    try {
      out = await driveJob({
        type: 'probe',
        maxSteps: 12,
        stepDelay: 250,
        onProgress: function (p) {
          self.setData({ probeLevel: 'info', probeMsg: '探测中…' + (p.progress || ''), probeLog: p.log || [] });
        }
      });
    } catch (e) {
      out = { ok: false, errMsg: String((e && e.message) || e || '未知错误'), log: [] };
    }
    this.setData({ probing: false });
    const log = (out && out.log) || [];
    const r = (out && out.result) || {};
    if (out && out.ok) {
      const methods = r.methods || [];
      this.setData({
        probeLevel: methods.length ? 'ok' : 'warn',
        probeMsg: methods.length
          ? ('找到 ' + methods.length + ' 个候选删除接口，已写入配置。\n下次在订单详情点「撤销开单」，程序会优先试它们。\n\n' + methods.join('\n'))
          : '这些服务里没找到删除类方法。请把下方日志截图发给开发继续排查。',
        probeLog: log
      });
      return;
    }
    this.setData({ probeLevel: 'err', probeMsg: (out && out.errMsg) || '探测失败', probeLog: log });
  }
});
