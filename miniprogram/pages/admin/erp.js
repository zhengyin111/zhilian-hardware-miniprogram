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
  erpApiSyncGoods, erpApiGoodsIndexBuild, erpBackfillBindings, driveJob,
  erpApiEtypeList, erpApiEtypeRefresh
} = require('../../services/erp');
const { isAdmin, isRealAdmin } = require('../../utils/auth');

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

// 🚨 模块级互斥闸：页面可以被销毁重建，但上一次同步的循环可能还在跑
//    （它只是不再更新界面）。重建后的新页面必须知道「已经有一个在跑」，
//    否则会同时开两个 goodsSync 抢同一个 ERP 会话（有 -11003 锁定风险）。
let goodsSyncBusy = false;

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

    // 默认经手人选人弹层（数据源 = 管家婆职员表，杜绝手填错编号）
    showEtypePicker: false,
    etypeOptions: [],
    etypeKeyword: '',
    etypeLoading: false,
    etypeErr: '',
    etypeNote: '',
    autoPush: false,
    apiEnabled: false,
    hasPassword: false,
    isPlatform: true,    // 平台管理员 = 可改账套与全局参数；公司管理员只配「我的 ERP 账号」
    personal: false,     // 本人已配置个人 ERP 账号
    testing: false,
    testLog: '',
    syncing: false,           // 存量补写（backfillBindings）用，别再和商品同步混一个开关

    // 同步商品编号：进度/结果常驻页面，不走任何阻塞弹窗
    syncRunning: false,
    syncCur: '',              // 当前这一步在干什么
    syncLog: '',              // 滚动日志 + 最终结果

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
    // 兜底：历史版本可能把 showLoading 漏在原地，那层 mask 盖在最上面，
    // 整个页面点哪都没反应（用户报的「对话框无法消除」）。每次进本页先收一次。
    wx.hideLoading();
    this.setData({ isAdmin: isAdmin() });
    // 上次离开页面时启动的同步可能还在后台跑：如实告诉用户，别让他重复点。
    if (goodsSyncBusy && !this.data.syncRunning) {
      this.setData({ syncLog: '后台还有一次同步在跑（上次离开页面时启动的），跑完再点「开始同步」。' });
    }
    if (isAdmin()) this.loadAll();
  },

  // 离开页面只让前端别再开新批，云端已启动的那一步会自己跑完：
  // 任务状态在云端，回来还能接着跑，不会留下半条映射。
  onUnload() {
    this._syncAbort = true;
    this._unloaded = true;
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
        hasPassword: !!c.hasPassword,
        personal: !!c.personal,
        isPlatform: isRealAdmin()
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

  // ===== 默认经手人选人（管家婆职员表） =====
  // 编号是开单报文里对 ERP 职员的唯一凭据，手填错 = 每张单业绩算错人 —— 只能从列表选。
  async loadEtypes(force) {
    if (this._etypeAll && this._etypeAll.length && !force) return this._etypeAll;
    this.setData({ etypeLoading: true, etypeErr: '', etypeNote: '' });
    try {
      let res = await erpApiEtypeList();
      let list = (res && res.list) || [];
      // 本地兜底（客户档案上用过的经手人）：能用就先给出候选，不再每次都去撞读不到的职员表
      const noteOf = (r) => {
        if (!r || !r.erpUnavailable) return '';
        return String(r.note || '') ||
          ('管家婆这个账号读不到「职员档案」，已改为列出客户档案上用过的经手人（编号来自 ERP 客户资料）。'
            + '要选更多职员，请到管家婆「基本信息 → 职员」确认有在职职员，并给该账号开「职员档案」查看权限。');
      };
      if (!list.length || (res && res.stale)) {
        const fresh = await erpApiEtypeRefresh();
        // 🚨 刷新失败必须把云端那句人话透出来。原来无论失败原因是什么，
        //    一律抛「职员表拉取为空：请检查 ERP 连接」—— 账号锁定 / 超时 / 没配账号
        //    全被糊成同一句，等于把唯一的排查线索扔了。
        if (fresh && fresh.success === false) {
          throw new Error(String(fresh.errMsg || '同步职员列表失败，请稍后重试'));
        }
        list = (fresh && fresh.list) || [];
        this._etypeRows = Number(fresh && fresh.rows) || 0;
        this._etypeRawKeys = (fresh && fresh.rawKeys) || [];
        const note = noteOf(fresh);
        if (list.length) {
          if (note) this.setData({ etypeNote: note });
        } else {
          // 查到行但认不出编号 → 摊列名（这是唯一能定位的证据）；一行都没有 → 说清查哪儿
          const n = this._etypeRows;
          const keys = (this._etypeRawKeys || []).join('、');
          throw new Error(n
            ? ('管家婆职员表查到 ' + n + ' 行，但认不出「职员编号」那一列。ERP 返回的列名：' + (keys || '（空）') + '。请把这行文字发给开发，按真实列名补上即可。')
            : '管家婆职员表一行都没查到，客户档案上也没有经手人可参考。请确认：①「基本信息 → 职员」里已有在职职员；② 这个 ERP 账号有「职员档案」查看权限。');
        }
      } else {
        this._etypeRows = Number(res && res.rows) || 0;
        this._etypeRawKeys = (res && res.rawKeys) || [];
        const note = noteOf(res);
        if (note) this.setData({ etypeNote: note });
      }
      this._etypeAll = list;
      return list;
    } catch (err) {
      this.setData({ etypeErr: String((err && err.message) || err) });
      return [];
    } finally { this.setData({ etypeLoading: false }); }
  },
  filterEtypeOptions() {
    const kw = String(this.data.etypeKeyword || '').trim().toLowerCase();
    const hit = (this._etypeAll || []).filter(function (x) {
      if (!kw) return true;
      return String(x.etypeName || '').toLowerCase().indexOf(kw) >= 0
        || String(x.etypeid || '').toLowerCase().indexOf(kw) >= 0;
    });
    hit.sort(function (a, b) { return (a.stop || 0) - (b.stop || 0); });
    this.setData({ etypeOptions: hit.slice(0, 100) });
  },
  async openEtypePicker() {
    this.setData({ showEtypePicker: true, etypeKeyword: '', etypeOptions: [] });
    const list = await this.loadEtypes(false);
    if (list.length) this.filterEtypeOptions();
  },
  closeEtypePicker() { this.setData({ showEtypePicker: false, etypeKeyword: '', etypeOptions: [] }); },
  noop() {},
  onEtypeKeyword(e) { this.setData({ etypeKeyword: e.detail.value }); this.filterEtypeOptions(); },
  async onEtypeRefresh() {
    const list = await this.loadEtypes(true);
    if (list.length) this.filterEtypeOptions();
    else wx.showToast({ title: this.data.etypeErr || '刷新失败', icon: 'none' });
  },
  pickEtype(e) {
    const { id, name, stop } = e.currentTarget.dataset;
    // 没有编号的行绝不能选：存下去 = 开单报文里 etypeid 空/错，业绩算错人
    if (!id) { wx.showToast({ title: '这一行没有职员编号，不能选', icon: 'none' }); return; }
    if (stop) { wx.showToast({ title: '该职员已停用，请选在职职员', icon: 'none' }); return; }
    this.setData({ apiEtypeid: String(id), apiEtypeName: name || String(id) });
    this.closeEtypePicker();
  },
  clearEtypePick() {
    this.setData({ apiEtypeid: '', apiEtypeName: '' });
    this.closeEtypePicker();
  },
  onApiPrefix(e) { this.setData({ apiBillPrefix: e.detail.value }); },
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

  // 一键把产品库型号换成 ERP 的真实 ptypeid（商品编号）。
  // 🚨 现在的做法（2026-10-19 起）：**先把 ERP 商品档案整份拉成索引，再本地比对**。
  //    旧做法是「每个型号去 ERP 搜一次」：胜为清单 2615 个型号 = 2615 次出网，
  //    接力任务一步只处理 1 个，跑一个多小时也跑不完 —— 用户看到的「一直有未映射」
  //    本质是根本没跑完，而不是匹配规则不对。
  //    改成索引后：拉档案 5 次出网，匹配零出网，每步能处理 25 个型号。
  //
  // 🚨🚨 这个流程**全程不弹任何阻塞框**（不用 showLoading + mask，也不弹结果窗）：
  //    ① 同步是长任务，mask 会把整个小程序锁死，用户连返回都点不了；
  //    ② 旧代码结尾调了本页根本不存在的 this.loadGoods() → 抛 TypeError →
  //       被 catch 成「同步失败」又弹第二个 showModal，两个模态叠在一起，
  //       前一个的回调被顶掉 → 界面上就卡着一个点不掉的框（用户报「对话框无法消除」）。
  //    现在进度/结果都常驻在页面上，随时可以离开；任务状态在云端，回来还能接着跑。
  async syncGoods() {
    if (this.data.syncRunning) return;
    if (goodsSyncBusy) {
      wx.showToast({ title: '上一次同步还在跑，等它结束', icon: 'none' });
      return;
    }
    // 第二道闸：还有没清掉的 loading（历史遗留 / 别的流程漏 hide）先收掉，
    // 否则它盖在最上层，什么按钮都点不动。
    wx.hideLoading();
    goodsSyncBusy = true;

    const MAX_ROUNDS = 20;      // 安全阀：每轮 300 个，20 轮够 6000 个型号
    const ROUND_LIMIT = 300;
    const PER_STEP = 25;        // 与云端 jobStepGoodsSync 的 BATCH 一致
    const stamp = () => {
      const d = new Date();
      const p2 = (n) => (n < 10 ? '0' + n : '' + n);
      return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
    };
    let rounds = 0;
    let accDone = 0, accFailed = 0, accExact = 0, accLoose = 0, accMissed = 0, accTodo = 0;
    let idxTotal = 0;
    let stopped = false;
    const accLooseList = [];
    const accMissList = [];

    // 状态行只保留最近 8 条，避免 setData 越滚越大。
    // 页面可能已被销毁（用户返回上一页）：此时不再 setData，否则控制台一片警告。
    const setSafe = (o) => { if (!this._unloaded) this.setData(o); };
    const put = (line) => {
      const arr = (this._syncLog || []).concat([stamp() + '  ' + line]);
      this._syncLog = arr.slice(-8);
      setSafe({ syncLog: this._syncLog.join('\n') });
    };

    this._syncAbort = false;
    this._syncLog = [];
    setSafe({ syncRunning: true, syncLog: '', syncCur: '准备中…' });
    put('开始同步（可离开本页，后台会继续）');

    try {
      // ① 拉档案索引（每片 400 条，正常 5 片）
      let chunk = 0;
      let done = false;
      let got = 0;
      for (let i = 0; i < 30 && !done; i++) {
        if (this._syncAbort) { stopped = true; break; }
        setSafe({ syncCur: '正在拉取 ERP 商品档案…' });
        const r = await erpApiGoodsIndexBuild(chunk);
        if (!r || r.success === false) throw new Error((r && r.errMsg) || '拉取 ERP 商品档案失败');
        if (r.total) idxTotal = r.total;
        if (r.rows) got += r.rows;
        put('已拉取 ERP 商品档案 ' + (idxTotal || got) + ' 条');
        done = !!r.done;
        if (!done) chunk = r.next;
      }
      if (stopped) { put('已停止（索引没拉完，下次会重新拉）'); return; }
      if (!done) throw new Error('ERP 商品档案条数异常，索引没拉完，请稍后重试');

      // ② 跑映射
      while (rounds < MAX_ROUNDS && !this._syncAbort) {
        rounds += 1;
        const round = rounds;
        const out = await driveJob({
          type: 'goodsSync',
          payload: { limit: ROUND_LIMIT },
          maxSteps: Math.ceil(ROUND_LIMIT / PER_STEP) + 10,
          stepDelay: 60,
          budgetMs: 240000,
          onProgress: (p) => {
            if (this._syncAbort) return;
            const base = String((p && p.progress) || '比对中');
            setSafe({ syncCur: (round > 1 ? ('第' + round + '批 · ') : '') + base });
          }
        });
        if (this._syncAbort) { stopped = true; break; }
        if (!out || !out.ok) {
          if (out && out.soft) {
            // 到时长上限：云端那一步还会自己跑完，这里不停下来也不要再开新批
            put('本批较慢，云端仍在继续（已映射 ' + accDone + ' 个）');
            break;
          }
          throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '同步失败');
        }
        const res = out.result || {};
        accDone += res.done || 0;
        accFailed += res.failed || 0;
        accExact += res.doneExact || 0;
        accLoose += res.doneLoose || 0;
        accMissed += res.missed || 0;
        (res.looseModels || []).forEach((m) => { if (accLooseList.indexOf(m) < 0) accLooseList.push(m); });
        (res.missSamples || []).forEach((m) => { if (accMissList.indexOf(m) < 0) accMissList.push(m); });
        if (!accTodo && (res.todo || res.unmapped)) accTodo = res.todo || res.unmapped;
        put('第 ' + round + ' 批完成：映射 ' + accDone + '（一致 ' + accExact + ' / 容差 ' + accLoose + '）· ERP 无此商品 ' + accMissed);
        if (!res.batch) break;                                  // 没有待映射的型号 → 跑完了
        if (!res.done && !res.missed && !res.failed) break;      // 一整批都没进展 → 别死循环
        await new Promise((r) => setTimeout(r, 300));            // 批间小间隔
      }

      // ③ 结果写进页面（不弹窗）
      put('———— 结果 ————');
      put('ERP 商品档案 ' + (idxTotal || '?') + ' 条');
      put('映射成功 ' + accDone + ' 个（完全一致 ' + accExact + ' / 容差 ' + accLoose + '）');
      if (accMissed) {
        put('ERP 里没有 ' + accMissed + ' 个（管家婆档案查不到，不是匹配没对上）');
        if (accMissList.length) put('例：' + accMissList.slice(0, 6).join('、'));
      }
      if (accLooseList.length) put('容差命中，建议抽查：' + accLooseList.slice(0, 6).join('、'));
      if (stopped) {
        put('已停止。再点「开始同步」会从剩下的型号继续。');
      } else if (accTodo && (accDone + accMissed) < accTodo) {
        put('还有 ' + (accTodo - accDone - accMissed) + ' 个没跑完，再点一次「开始同步」继续。');
      } else {
        put('全部跑完。');
      }
      this.refreshStats();
    } catch (e) {
      put('同步失败：' + failMsg(e, '未知错误'));
    } finally {
      goodsSyncBusy = false;
      setSafe({ syncRunning: false, syncCur: '' });
    }
  },

  // 用户主动停止：只让前端别再开新批，云端已启动的那一步会自己跑完（不会留下半条映射）。
  stopSyncGoods() {
    if (!this.data.syncRunning) return;
    this._syncAbort = true;
    this.setData({ syncCur: '正在停止（当前这批跑完就停）…' });
  },

  // 同步完只刷「映射条数」这一个数字。⚠️ 必须用真实存在的方法：
  // 旧代码这里写的是 this.loadGoods()（本页没有这个方法）→ TypeError → 界面叠出第二个弹窗。
  async refreshStats() {
    try {
      const ov = await erpOverview();
      if (!ov || ov.success === false) return;
      this.setData({
        stats: {
          custCount: ov.custCount != null ? ov.custCount : this.data.stats.custCount,
          goodsCount: ov.goodsCount != null ? ov.goodsCount : this.data.stats.goodsCount
        }
      });
    } catch (e) { /* 只是刷新数字，失败不打扰用户 */ }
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
