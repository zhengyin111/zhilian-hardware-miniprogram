// pages/admin/kb/kb.js —— AI 知识库管理（v1.6.0）
// scope=global：仅超管可进；scope=company：公司管理员可进（管理本公司知识库）
const { themed } = require('../../../utils/theme');
const ai = require('../../../services/ai');
const { isPlatformManager, isCompanyAdmin } = require('../../../utils/auth');
// v1.6.23：导出知识库模板（复用管理端同一份 SheetJS，容错加载）
let XLSX = null;
try { XLSX = require('../vendor/xlsx.full.min.js'); } catch (e) { XLSX = null; }
// v1.8.135：上传原版报价表用的解析器（与云函数动态价库结构一致）
const DYNPRICE = require('../../../utils/dynPriceParse');

// v1.6.19：后台导入任务的 taskId 存在本机 —— 出去再进来也能恢复进度条并继续轮询
const IMPORT_JOBS_KEY = 'ai.kbImportJobs';

// v1.6.25：任务进度百分比（已处理 = written + skipped + failed；总量 > 0 才算；完成恒 100）
// v1.6.29：AI 学习（model）的 total 是「学习单元」数、written 是「知识条目」数（1 单元可能拆出多条），
//   两者不同量纲 → model 模式优先用 done/total（已学习单元数 / 单元总数）。
function jobPct(pg) {
  const total = Number(pg && pg.total) || 0;
  if (pg && pg.state === 'done') return 100;
  if (pg && pg.model) {
    const dn = Number(pg.done) || 0;
    if (total > 0) return Math.min(99, Math.round(dn * 100 / total));
    return 0;
  }
  const done = (Number(pg && pg.written) || 0) + (Number(pg && pg.skipped) || 0) + (Number(pg && pg.failed) || 0);
  if (total > 0) return Math.min(99, Math.round(done * 100 / total));
  return 0;
}
// 把任务信息合并进数组（按 taskId upsert）
function upsertJob(list, job) {
  const arr = (list || []).slice();
  const i = arr.findIndex(function (x) { return x && x.taskId === job.taskId; });
  if (i >= 0) { arr[i] = Object.assign({}, arr[i], job); return arr; }
  arr.push(job);
  return arr;
}

Page(themed({
  data: {
    // v1.6.30：embedded（内嵌在 AI 设置里）/ canGlobal / canCompany
    scope: 'global',
    // v1.6.82：onLoad 判定身份前不渲染（kbReady=false）—— 否则首帧会用默认 scope='global' 但 canGlobal=false
    //   先画出「公司知识库 + 上传区」，等 setData 后跳成「平台知识库」，看起来像先弹了上传窗口再恢复
    kbReady: false,
    // v1.8.135：内置基线状态返回前不渲染正文 —— 修「进知识库先闪一下旧的上传维护界面，再跳成新版」
    baseReady: false,
    // v1.6.83：知识库分两个入口 —— kbTab：'upload' 上传维护（上传 / 学习任务 / 公司上传开关）
    //   / 'list' 知识条目（搜索 / 列表 / 编辑删除）。v1.8.134 起默认停在知识条目。
    kbTab: 'list',
    embedded: false,
    canGlobal: false,
    canCompany: false,
    companyName: '',
    items: [],
    filtered: [],
    kw: '',
    // v1.6.81：分页（服务端一次只取一页 → 不再拉全库撞 3 秒超时）
    kbTotal: 0,
    kbHasMore: false,
    kbLoading: false,
    kbSkip: 0,
    kbPageSize: 60,
    editing: false,
    editId: '',
    form: { title: '', content: '', tags: '' },
    busy: false,
    // v1.6.1 批量导入
    // v1.6.16：公司知识库上传开关（超管在全局知识库页顶部可开/关；关闭时公司不可上传/编辑）
    // v1.6.53：默认关闭
    allowCompanyUpload: false,
    savingSwitch: false,
    canUpload: true,
    syncing: false,   // v1.6.106：小程序知识库正在同步商品库
    // v1.8.23：自动学习面板（超管）：AI 自己学到的同义叫法 + 学习日志
    synOpen: false,
    synItems: [],
    synLoading: false,
    synTerm: '',
    synGroup: '',
    learnLogItems: [],
    memItems: [],
    synAdding: false,
    autoLearnOn: true,      // v1.8.24：自动学习总开关（缺省开启）
    autoLearnSaving: false,
    // v1.8.130：干净基线（WorkBuddy 知识与技能全量移交、关闭自主学习）
    cleanBaseOn: false,
    cleanBaseSaving: false,
    cleanCounts: {},
    cleanPackVersion: '',
    cleanBusy: false,
    // v1.8.132：动态价库（铜缆/光缆/蓄电池 + 当日铜/铅价）
    livePrice: null,
    livePriceStats: null,
    liveCopperInput: '',
    liveLeadInput: '',
    livePriceBusy: false,
    livePriceTables: null,
    liveTableCopperText: '',
    liveTableBatteryText: '',
    liveUploadBusy: false,
    // v1.8.138：自动维护状态 + 今日取价
    liveAuto: { cls: '', title: '自动维护中', sub: '' },
    liveCopperText: '—',
    liveCopperSub: '今日尚未取价',
    liveLeadText: '—',
    liveLeadSub: '今日尚未取价',
    liveTodayText: '',
    // v1.6.25：后台导入任务列表（可同时多个，互不覆盖）—— 每项 {taskId,name,mode,state,total,written,skipped,failed,pct}
    importJobs: [],
    kbUploadList: [],   // v1.6.126：文件上传记录（已完成/未学完/失败）
    kbMissCount: 0,     // v1.6.126：没学完/失败的文件数（顶部提示条）
    allUploadsDone: true,
    // v1.6.18：可见范围多选（访客 / 工程商 / 经销商）—— 点击顶部「可见范围」卡片弹出
    roleSheet: false,
    roleOptions: [
      { key: 'visitor', name: '访客' },
      { key: 'wholesaler', name: '工程商' },
      { key: 'dealer', name: '经销商' }
    ],
    roleSel: { visitor: true, wholesaler: true, dealer: true },
    roleCount: 3,
    roleSummary: '全员可见',
    // v1.6.19：批量删除（多选）
    selectMode: false,
    selectedIds: [],
    bulkOpen: false, bulkKw: '', bulkPreview: false, bulkMatchN: 0, bulkSamples: [],
    bulkBusy: false, bulkRemoved: 0, bulkPct: 0, bulkTaskId: '',
    selectedCount: 0,
    // v1.8.11：知识沉淀审阅（普通用户触发的候选推送给对应权限管理员；堆叠卡左右滑；历史全留存）
    globalPendingCount: 0,
    companyPendingCount: 0,
    reviewOpen: false,
    // v1.8.16：审阅弹层打开时锁定页面滚动（隐藏遮罩后面的页面也滑不动）
    reviewOpenStyle: '',
    reviewScope: 'global',
    reviewMode: 'pending',
    reviewCards: [],
    reviewPendingShown: 0,
    reviewHistory: [],
    reviewHistoryMore: false,
    reviewLoading: false,
    reviewActing: false,
    touchStyle: '',
    dragDx: 0
  },

  openRoleSheet() {
    this.setData({ roleSheet: true });
  },
  // v1.6.19：把进行中的导入任务存本机（出去再进来还能看到进度）
  saveImportJobs(jobs) {
    try { wx.setStorageSync(IMPORT_JOBS_KEY, jobs || []); } catch (e) {}
  },
  loadImportJobs() {
    try {
      const arr = wx.getStorageSync(IMPORT_JOBS_KEY);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  },
  clearImportJob(taskId) {
    const rest = this.loadImportJobs().filter(function (j) { return j.taskId !== taskId; });
    this.saveImportJobs(rest);
  },

  closeRoleSheet() { this.setData({ roleSheet: false }); },
  toggleRole(e) {
    const k = e.currentTarget.dataset.k;
    const sel = Object.assign({}, this.data.roleSel);
    sel[k] = !sel[k];
    this.setData(Object.assign({ roleSel: sel }, this.roleMeta(sel)));
  },
  // 确认可见范围：更新顶部统计卡（当前筛选视图）并记住，下一次「增加一条新知识」默认带上
  confirmRole() {
    const pick = ['visitor', 'wholesaler', 'dealer'].filter((k) => this.data.roleSel[k]);
    if (!pick.length) { wx.showToast({ title: '至少选择一种身份', icon: 'none' }); return; }
    this.setData({ roleSheet: false });
    wx.showToast({ title: '可见范围：' + this.roleMeta(this.data.roleSel).roleSummary, icon: 'none' });
  },

  // v1.6.19：批量删除 —— 进入多选模式 / 勾选 / 全选 / 删除所选
  openSelect() {
    if (!(this.data.filtered || []).length) { wx.showToast({ title: '没有可删除的条目', icon: 'none' }); return; }
    this.setData({ selectMode: true, selectedIds: [], selectedCount: 0, filtered: this._applyChecked([]) });
  },
  cancelSelect() { this.setData({ selectMode: false, selectedIds: [], selectedCount: 0, filtered: (this.data.filtered || []).map(function (x) { return Object.assign({}, x, { checked: false }); }) }); },
  // v1.6.111：★ WXML 不支持 selectedIds.indexOf(...) 方法调用 → 勾选框永远不亮。
  //   现在：给 filtered 每一项写 checked 字段（选中集合变了就重算），模板只看 item.checked。
  _applyChecked(sel) {
    const list = (this.data.filtered || []).map(function (x) { return Object.assign({}, x, { checked: sel.indexOf(x.id) >= 0 }); });
    return list;
  },
  toggleSelect(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const cur = (this.data.selectedIds || []).slice();
    const i = cur.indexOf(id);
    if (i >= 0) cur.splice(i, 1); else cur.push(id);
    this.setData({ selectedIds: cur, selectedCount: cur.length, filtered: this._applyChecked(cur) });
  },
  toggleSelectAll() {
    const all = (this.data.filtered || []).map(function (x) { return x.id; }).filter(Boolean);
    const sel = (this.data.selectedIds || []);
    if (sel.length >= all.length && all.length) { this.setData({ selectedIds: [], selectedCount: 0, filtered: this._applyChecked([]) }); return; }
    this.setData({ selectedIds: all, selectedCount: all.length, filtered: this._applyChecked(all) });
  },
  // v1.6.112：★ 按关键词整批清理 —— 打开弹层、输入关键词、预览匹配条数/样例、确认后批量删
  openBulkClean() {
    this.setData({ bulkOpen: true, bulkKw: '', bulkPreview: false, bulkMatchN: 0, bulkSamples: [] });
  },
  closeBulkClean() { this.setData({ bulkOpen: false }); },
  onBulkKw(e) {
    const kw = String((e && e.detail && e.detail.value) || '');
    this.setData({ bulkKw: kw });
    if (this._bulkT) clearTimeout(this._bulkT);
    this._bulkT = setTimeout(() => { try { this._bulkPreview(kw); } catch (err) {} }, 250);
  },
  async _bulkPreview(kw) {
    const k = String(kw || '').trim().toLowerCase();
    if (!k) { this.setData({ bulkPreview: false, bulkMatchN: 0, bulkSamples: [] }); return; }
    // 先用当前已加载的条目（前 60 条）粗略预览，提示「至少匹配 N 条」
    const all = (this.data.filtered || this.data.items || []).filter(function (it) {
      return ((it.title || '') + ' ' + (it.content || '') + ' ' + ((it.tags || []).join(','))).toLowerCase().indexOf(k) >= 0;
    });
    this.setData({ bulkPreview: true, bulkMatchN: all.length, bulkSamples: all.slice(0, 5).map(function (it) { return it.title || (it.content || '').slice(0, 40); }) });
  },
  // v1.6.115：★ 批量清理 → 云端后台删（定时触发器每 20 秒删 500 条），前端只轮询进度；
  //   关掉弹层也会继续删（bulkOpen=false 但 _cleanWatch 仍在看进度），不用一直挂在「清理中」。
  async doBulkClean() {
    const kw = String(this.data.bulkKw || '').trim();
    if (!kw) { wx.showToast({ title: '请填写关键词', icon: 'none' }); return; }
    if (this.data.bulkBusy) return;
    const r0 = await new Promise(function (resolve) {
      wx.showModal({ title: '批量清理', content: '删除「' + kw + '」匹配到的知识条目？删除后 AI 不再引用，不可恢复。', confirmText: '删除', success: function (res) { resolve(res.confirm); }, fail: function () { resolve(false); } });
    });
    if (!r0) return;
    try {
      // v1.6.116：★ 首次只建任务（毫秒级，不删条），随后只看进度 —— 不再紧跟一次同步推进（那步要删 60 条，必超 3 秒）
      const st = await ai.kbRemoveByKeyword(this.data.scope, kw, {});
      if (!st || !st.success || !st.taskId) { wx.showModal({ title: '清理失败', content: (st && st.errMsg) || '请稍后重试', showCancel: false }); return; }
      const taskId = st.taskId;
      this.setData({ bulkBusy: true, bulkRemoved: 0, bulkPct: 0, bulkTaskId: taskId, bulkMatchN: this.data.bulkMatchN || 0 });
      wx.showToast({ title: '已开始后台清理，可在弹层看进度', icon: 'none', duration: 2000 });
      this._watchBulk(taskId);
    } catch (e) { wx.showToast({ title: '清理失败：' + ((e && e.message) || '网络异常').slice(0, 30), icon: 'none' }); }
  },
  // 轮询清理任务进度（2 秒一次；弹层关了也继续，直到 done）
  _watchBulk(taskId) {
    if (this._bulkWatching) return;
    this._bulkWatching = true;
    const that = this;
    const tick = async function () {
      if (!that._bulkWatching) return;
      let pr = null;
      // v1.6.119：轮询时带 push=1（顺带推进一小片 ≤2.2s）—— 不依赖定时器，进度一定能涨
      try { pr = await ai.kbCleanPoll(taskId, { push: true }); } catch (e) { pr = null; }
      if (pr && pr.success) {
        const removed = (pr.progress && pr.progress.removed) || 0;
        const done = !!pr.done;
        const total = Math.max(that.data.bulkMatchN || 0, removed);
        const pct = total ? Math.min(100, Math.round(removed / total * 100)) : 0;
        that.setData({ bulkRemoved: removed, bulkPct: pct });
        if (done) {
          that._bulkWatching = false;
          const canceled = pr.status === 'canceled';
          that.setData({ bulkBusy: false });
          wx.showToast({ title: canceled ? ('已停止：共删除 ' + removed + ' 条') : ('已删除 ' + removed + ' 条匹配条目'), icon: 'none', duration: 2600 });
          that.setData({ bulkOpen: false });
          try { await that.load(); } catch (eL) {}
          return;
        }
      }
      that._bulkTimer = setTimeout(tick, 4000);
    };
    tick();
  },

  // v1.6.117：★ 停止后台批量清理 —— 把任务标成 canceled（云端下一片开始前就会停），已删的不可恢复
  async stopBulkClean() {
    const taskId = String(this.data.bulkTaskId || '');
    if (!taskId) { this.setData({ bulkBusy: false, bulkOpen: false }); return; }
    const r = await new Promise(function (resolve) {
      wx.showModal({ title: '停止清理', content: '停止后不会再删除新的条目；已经删掉的无法恢复。确定停止？', confirmText: '停止', success: function (res) { resolve(res.confirm); }, fail: function () { resolve(false); } });
    });
    if (!r) return;
    try {
      const sr = await ai.kbCleanStop(taskId);
      if (sr && sr.success) {
        this._bulkWatching = false;
        if (this._bulkTimer) { clearTimeout(this._bulkTimer); this._bulkTimer = null; }
        this.setData({ bulkBusy: false });
        wx.showToast({ title: '已停止：共删除 ' + (sr.removed || 0) + ' 条', icon: 'none', duration: 2400 });
        this.setData({ bulkOpen: false });
        try { await this.load(); } catch (eL) {}
      } else {
        wx.showToast({ title: (sr && sr.errMsg) || '停止失败，请重试', icon: 'none' });
      }
    } catch (e) { wx.showToast({ title: '停止失败：' + ((e && e.message) || '网络异常').slice(0, 30), icon: 'none' }); }
  },

  // v1.6.118：★ 多选删除也提到云端 —— 之前一次同步逐条删 50 条，必超 3 秒 → 「选 60 只能删 10」。
  //   现在：建任务（毫秒级返回 taskId）→ 云端定时器每片 500 条删 → 前端轮询进度，弹层显示「已删 N 条」。
  async doBatchDelete() {
    const ids = (this.data.selectedIds || []).slice();
    if (!ids.length) { wx.showToast({ title: '请先勾选要删除的条目', icon: 'none' }); return; }
    const r = await new Promise(function (resolve) {
      wx.showModal({ title: '批量删除', content: '删除所选 ' + ids.length + ' 条知识？删除后 AI 不再引用，不可恢复。', confirmText: '删除', success: function (res) { resolve(res.confirm); }, fail: function () { resolve(false); } });
    });
    if (!r) return;
    try {
      const st = await ai.kbRemoveMany(ids, {});
      if (!st || !st.success || !st.taskId) { wx.showModal({ title: '删除失败', content: (st && st.errMsg) || '请稍后重试', showCancel: false }); return; }
      const taskId = st.taskId;
      this.setData({ bulkBusy: true, bulkRemoved: 0, bulkPct: 0, bulkTaskId: taskId, bulkMatchN: ids.length, bulkOpen: true, bulkKw: '所选 ' + ids.length + ' 条' });
      wx.showToast({ title: '已开始后台删除，可在弹层看进度', icon: 'none', duration: 2000 });
      // 清空选中态（删除在后台进行；完成时 _watchBulk 会刷新列表）
      this.setData({ selectMode: false, selectedIds: [], selectedCount: 0 });
      this._watchBulk(taskId);
    } catch (e) { wx.showToast({ title: '删除失败：' + ((e && e.message) || '网络异常').slice(0, 30), icon: 'none' }); }
  },

  roleMeta(sel) {
    const all = ['visitor', 'wholesaler', 'dealer'];
    const pick = all.filter(function (k) { return sel && sel[k]; });
    const names = { visitor: '访客', wholesaler: '工程商', dealer: '经销商' };
    return {
      roleCount: pick.length,
      roleSummary: pick.length >= 3 ? '全员可见' : (pick.length === 0 ? '未选择' : pick.map(function (k) { return names[k]; }).join('、'))
    };
  },

  onLoad(options) {
    // v1.6.30：scope='all' 表示内嵌在「通用设置 → AI 设置」里（作为组件页使用）：
    //   · 超管：可切换「全局知识库 / 公司知识库」两段（有公司才显示公司段）
    //   · 公司管理员：只有公司段
    //   · 其他人：无权限提示
    const opts = options || {};
    this._autoOpenReview = opts.openReview === '1' || opts.openReview === 1 || opts.review === '1';
    this._pendingPool = [];
    const embedded = opts.embedded === '1' || opts.embedded === 1;
    // v1.6.83：?tab=list=条目管理（从「查看知识库条目」进）；?tab=upload=上传维护（从「上传与维护」进）；缺省 upload
    // v1.8.134：手动上传入口已移除，默认停在「知识条目」；tab=maintain 进来直接打开维护弹层
    const kbTab = (opts.tab === 'upload') ? 'upload' : 'list';
    this._wantMaintain = opts.tab === 'maintain';
    let scope = opts.scope === 'company' ? 'company' : (opts.scope === 'kbbase' ? 'kbbase' : (opts.scope === 'all' ? 'all' : 'global'));
    // v1.6.81：getApp().globalData.isSuper 直达（不等 waitReady）—— 超管登录回包落地后 isPlatformManager 才为 true，
    //   这里再加一层实时判断，避免「超管进来却判成非超管 → 只看到公司库」。
    let isSuperNow = false;
    try { const g = (getApp && getApp().globalData) || {}; isSuperNow = !!g.isSuper; } catch (e) {}
    const canGlobal = isPlatformManager() || isSuperNow;
    const canCompany = isCompanyAdmin();
    if (embedded) {
      // 内嵌模式由父级（AI 设置）隐藏返回头；这里按身份决定可看范围
      if (scope === 'all') scope = (canGlobal && this.data.scope !== 'company') ? 'global' : (canCompany ? 'company' : 'global');
      if (scope === 'global' && !canGlobal && canCompany) scope = 'company';
      if (scope === 'company' && !canCompany) scope = canGlobal ? 'global' : 'company';
      this.setData({ scope: scope, embedded: true, canGlobal: canGlobal, canCompany: canCompany, kbTab: kbTab, kbReady: true });
      this.load();
      this.restoreImportJobs();
      this.loadPendingCounts();
      try { this.loadCleanBase(); } catch (eCB0) {}
      return;
    }
    // v1.6.81：独立页（从设置页「查看知识库条目」进来）—— 超管能同时看「平台知识库（全局）」和「公司知识库」两段，
    //   默认停在平台知识库（超管优先）；公司管理员只有公司段。之前这里只显示公司库 → 超管进来看不到平台知识库。
    if (scope === 'all') scope = canGlobal ? 'global' : (canCompany ? 'company' : 'global');
    if (scope === 'global' && !canGlobal && canCompany) scope = 'company';
    if (scope === 'company' && !canCompany) {
      if (canGlobal) scope = 'global';
      else {
        wx.showToast({ title: '仅公司管理员可管理', icon: 'none' });
        setTimeout(function () { wx.navigateBack({ delta: 1 }); }, 600);
        return;
      }
    }
    if (scope === 'global' && !canGlobal) {
      wx.showToast({ title: '仅超级管理员可管理', icon: 'none' });
      setTimeout(function () { wx.navigateBack({ delta: 1 }); }, 600);
      return;
    }
    this.setData({ scope: scope, embedded: false, canGlobal: canGlobal, canCompany: canCompany, kbTab: kbTab, kbReady: true });
    this.load();
    // v1.6.19：恢复上次未完成的后台导入任务（出去再进来也能看到进度、继续轮询）
    this.restoreImportJobs();
    this.loadPendingCounts();
    try { this.loadCleanBase(); } catch (eCB0) {}
  },
  // v1.6.83：两个入口切换（上传维护 / 知识条目）—— 同一页两段，不必来回去设置页
  setKbTab(e) {
    const t = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.t;
    if (t !== 'upload' && t !== 'list') return;
    if (t === this.data.kbTab) return;
    this.setData({ kbTab: t });
    // 切到「知识条目」时若还没加载过（或为空）就拉一次
    if (t === 'list' && !(this.data.items || []).length) this.load({ silent: true });
  },
  // v1.6.30：内嵌时切换「全局 / 公司」知识库
  switchScope(e) {
    const sc = e.currentTarget.dataset.s;
    if (sc === this.data.scope) return;
    if ((sc === 'global' || sc === 'kbbase') && !this.data.canGlobal) return;
    if (sc === 'company' && !this.data.canCompany) return;
    this.setData({ scope: sc, kw: '', filtered: [], items: [], kbTotal: 0, kbHasMore: false, kbSkip: 0 });
    this.load({ silent: true });
    this.restoreImportJobs();
    this.loadPendingCounts();
  },
  // v1.6.20：页面重新显示时补拉一次后台导入进度（离开期间轮询停了）
  onShow() {
    // v1.6.30：内嵌模式里切「全局/公司」会重新 load；外链进入的首次 onLoad 已经 load 过，不重复
    this._dead = false;
    // v1.6.81：超管身份可能晚于 onLoad 才落地（登录回包）→ 落地后把 canGlobal 补上（否则只看到公司库）
    try {
      const g = (getApp && getApp().globalData) || {};
      if (g.isSuper === true && !this.data.canGlobal) {
        this.setData({ canGlobal: true });
        if (this.data.scope === 'company') { /* 停在用户当前选的分段，不强行跳 */ }
        else this.load();
      }
    } catch (e) {}
    this.resumeImportJobs();
    // v1.6.126：同步刷新「文件上传记录」
    try { this.loadKbUploadList(); } catch (e) {}
    // v1.8.11：刷新待审角标并开启 15s 轻量轮询（页面隐藏/销毁时清理定时器，防泄漏）
    this.loadPendingCounts();
    const that = this;
    if (this._badgeTimer) clearInterval(this._badgeTimer);
    this._badgeTimer = setInterval(function () { that.loadPendingCounts(); }, 60000);
    if (this._autoOpenReview) {
      this._autoOpenReview = false;
      this.openReview();
    }
  },
  // v1.6.78：页面销毁/隐藏 → 旧轮询链停（否则离开页面还在每 1.2s 轮询 kbImportPoll，频频撞 3 秒超时）
  onUnload() {
    this._dead = true; this._watchGen = (this._watchGen || 0) + 1; this._importWatching = false;
    if (this._badgeTimer) { clearInterval(this._badgeTimer); this._badgeTimer = null; }
  },
  onHide() {
    if (this._badgeTimer) { clearInterval(this._badgeTimer); this._badgeTimer = null; }
  },

  // ── v1.8.23：★ 自动学习面板 —— 超管查看 / 删除 AI 自学的同义叫法，助它越用越准且可纠偏 ──
  openSyn() {
    if (this.data.scope !== 'global' || !this.data.canGlobal) {
      wx.showToast({ title: '仅超管可在平台知识库查看自动学习', icon: 'none' });
      return;
    }
    this.setData({ synOpen: true, reviewOpenStyle: 'overflow: hidden;', synLoading: true });
    this.loadSyn();
  },
  closeSyn() {
    this.setData({ synOpen: false, reviewOpenStyle: '', synLoading: false });
  },
  // v1.8.43：长期记忆候选列表 + 采用/丢弃
  loadMem() {
    const that = this;
    Promise.resolve(ai.memLongList()).then(function (r) {
      that.setData({ memItems: (r && r.success && r.items) || [] });
    }).catch(function () {});
  },
  decideMem(e) {
    const id = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '');
    if (!id) return;
    const approve = !(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.no);
    const that = this;
    Promise.resolve(ai.memLongDecide(id, approve)).then(function (r) {
      if (!r || !r.success) return wx.showToast({ title: (r && r.errMsg) || '操作失败', icon: 'none' });
      wx.showToast({ title: approve ? '已采用' : '已丢弃', icon: 'none' });
      that.loadMem();
    }).catch(function () { wx.showToast({ title: '操作失败', icon: 'none' }); });
  },
  loadSyn() {
    const that = this;
    try { this.loadMem(); } catch (eM) {}
    Promise.resolve(ai.synList()).then(function (r) {
      that.setData({ synItems: (r && r.success && r.items) || [], synLoading: false });
    }).catch(function () { that.setData({ synLoading: false }); });
    Promise.resolve(ai.learnLog()).then(function (r) {
      that.setData({ learnLogItems: (r && r.success && r.items) || [] });
    }).catch(function () {});
    Promise.resolve(ai.autoLearnSwitch()).then(function (r) {
      if (r && r.success) that.setData({ autoLearnOn: r.enabled !== false });
    }).catch(function () {});
    try { this.loadCleanBase(); } catch (eCB) {}
    try { this.loadLivePrice(); } catch (eLP) {}
  },
  // v1.8.132：动态价库状态（仅超管）
  loadLivePrice() {
    const that = this;
    Promise.resolve(ai.livePriceStatus()).then(function (r) {
      if (r && r.success) {
        const t = r.tables || {};
        const ct = t.copper ? ((t.copper.source === 'uploaded' ? t.copper.name : '内置价库') + ' · ' + (t.copper.models || 0) + ' 款') : '';
        const bt = t.battery ? ((t.battery.source === 'uploaded' ? t.battery.name : '内置价库') + ' · ' + (t.battery.models || 0) + ' 规格') : '';
        // v1.8.138：自动维护状态（每天 10:00 自动取价）与今日取价价格
        const pad2 = function (n) { return n < 10 ? ('0' + n) : String(n); };
        const clockOf = function (ts) { if (!ts) return ''; const d = new Date(Number(ts) + 8 * 3600 * 1000); return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()); };
        const today = r.date || '';
        const autoDay = r.autoCronDay || '';
        const autoErr = r.autoErr || '';
        const cnHour = Number(r.cnHour) || 0;
        let cls = '', title = '自动维护中', sub = '每天 10:00 自动取价并同步铜缆 / 光缆 / 电池商品价';
        if (autoDay === today) {
          cls = 'kb-auto-strip-ok';
          title = '自动维护正常 · 今日已自动取价';
          sub = '今日 ' + (clockOf(r.autoCronAt || r.updatedAt) || '10:00') + ' 自动取价并同步商品价 · 每天 10:00 定时执行';
        } else if (autoErr && r.autoTryDay === today) {
          cls = 'kb-auto-strip-err';
          title = '自动维护异常 · 今日自动取价未成功';
          sub = (clockOf(r.autoTryAt) ? ('今日 ' + clockOf(r.autoTryAt) + ' 尝试：') : '') + autoErr + '（后续每小时自动重试，也可点下方「刷新今日价」）';
        } else if (r.mode === 'manual') {
          cls = 'kb-auto-strip-warn';
          title = '自动维护中 · 今日为管理员手工设定价';
          sub = '每天 10:00 自动取价；管理员手工设定优先，不会被自动覆盖';
        } else if (cnHour >= 11) {
          cls = 'kb-auto-strip-err';
          title = '自动维护待检查 · 今日 10:00 未见取价记录';
          sub = '可能定时任务未触发或正在重试；可点下方「刷新今日价」立刻取价';
        } else if (cnHour >= 10) {
          title = '自动维护中 · 今日 10:00 自动取价处理中';
          sub = '稍候片刻，取价完成后这里会显示今日价格与时间';
        } else {
          title = '自动维护中 · 等待今日 10:00 自动取价';
        }
        const srcTxt = function (v) {
          const x = String(v || '');
          if (/worldmetalres/i.test(x)) return '在线抓取（长江现货）';
          if (/管理员/.test(x)) return '管理员手工设定';
          if (/离线/.test(x)) return '离线缓存（未能在线刷新）';
          if (/当日缓存/.test(x)) return '当日缓存';
          return x || '—';
        };
        const cu = r.copper != null ? String(r.copper) : '';
        const pb = r.lead != null ? String(r.lead) : '';
        const upd = clockOf(r.autoCronAt || r.updatedAt);
        const todayText = '取价日期 ' + (today || '—') + (upd ? (' · 写入时间 ' + upd) : '') + ' · 铜：' + srcTxt(r.sourceCopper) + ' · 铅：' + srcTxt(r.sourceLead);
        that.setData({
          livePrice: r, livePriceStats: r.stats || null, livePriceTables: r.tables || null,
          liveTableCopperText: ct, liveTableBatteryText: bt,
          liveAuto: { cls: cls, title: title, sub: sub },
          liveCopperText: cu || '—', liveCopperSub: cu ? ('元/吨 → 铜缆价档 ' + (r.copperRef != null ? r.copperRef : '—')) : '今日尚未取价',
          liveLeadText: pb || '—', liveLeadSub: pb ? ('元/吨 → 电池价档 ' + (r.leadBand != null ? r.leadBand : '—')) : '今日尚未取价',
          liveTodayText: todayText,
          liveCopperInput: r.copper != null ? String(r.copper) : '', liveLeadInput: r.lead != null ? String(r.lead) : ''
        });
      }
    }).catch(function () {});
  },
  // v1.8.135：上传供应商原版报价表（网线/铜缆 或 蓄电池）→ 解析成价库 JSON → 上传云存储 → 云端覆盖价库并同步商品价
  onDynTableTap(e) {
    const kind = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.kind) === 'battery' ? 'battery' : 'copper';
    this.pickDynTable(kind);
  },
  pickDynTable(kind) {
    if (this.data.liveUploadBusy) return;
    if (!XLSX) { wx.showToast({ title: '表格解析库未加载', icon: 'none' }); return; }
    const self = this;
    wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['xlsx', 'xls'],
      success: function (r) { const f = (r.tempFiles || [])[0]; if (f) self.importDynTable(kind, f.path, f.name); },
      fail: function (err) {
        const msg = String((err && err.errMsg) || '');
        if (msg.indexOf('cancel') < 0) {
          wx.showModal({ title: '这里选不了文件', content: '开发者工具不支持微信文件选择，请在真机 / PC 微信里操作。', showCancel: false });
        }
      }
    });
  },
  importDynTable(kind, path, name) {
    if (this.data.liveUploadBusy) return;
    const self = this;
    this.setData({ liveUploadBusy: true });
    wx.showLoading({ title: '解析价表…', mask: true });
    wx.getFileSystemManager().readFile({
      filePath: path,
      success: function (r) {
        let res = null;
        try {
          const wb = XLSX.read(r.data, { type: 'array' });
          res = kind === 'copper' ? DYNPRICE.parseCopperWorkbook(wb, XLSX, name || '') : DYNPRICE.parseBatteryWorkbook(wb, XLSX, name || '');
        } catch (e) { res = null; }
        if (!res || !res.ok) {
          wx.hideLoading(); self.setData({ liveUploadBusy: false });
          wx.showModal({
            title: '价表无法识别',
            content: kind === 'copper'
              ? '请上传《胜为铜缆报价表》原版 .xlsx（含「箱线铜价变动表」等表头与铜价档列）。'
              : '请上传《力锐斯蓄电池报价表》原版 .xlsx（含经销商 / 工程商两张报价表与铅价区间列）。',
            showCancel: false
          });
          return;
        }
        const tmp = wx.env.USER_DATA_PATH + '/dyn_' + kind + '_' + Date.now() + '.json';
        wx.getFileSystemManager().writeFile({
          filePath: tmp, data: JSON.stringify(res.data), encoding: 'utf8',
          success: function () {
            wx.cloud.uploadFile({
              cloudPath: 'ai/dynprice/' + kind + '_' + Date.now() + '.json', filePath: tmp,
              success: function (up) {
                wx.showLoading({ title: '写入价表并同步商品…', mask: true });
                Promise.resolve(ai.livePriceImport({ kind: kind, fileID: up.fileID, name: name || '' })).then(function (ret) {
                  wx.hideLoading(); self.setData({ liveUploadBusy: false });
                  if (!ret || !ret.success) {
                    wx.showModal({ title: '上传失败', content: (ret && ret.errMsg) || '请稍后重试', showCancel: false });
                    return;
                  }
                  const p = ret.products || {};
                  wx.showModal({
                    title: '价表已更新',
                    content: (kind === 'copper' ? '铜缆' : '蓄电池') + '价表已生效：' + (ret.models || 0) + ' 款' + (kind === 'copper' ? ('，' + (ret.sheets || 0) + ' 张表') : ('，' + (ret.bands || 0) + ' 个铅价档'))
                      + '\n商品库：新增 ' + (p.created || 0) + ' · 更新 ' + (p.updated || 0) + ' · 未变 ' + (p.unchanged || 0) + (p.failed ? (' · 失败 ' + p.failed) : '')
                      + '\n当日档位：' + (kind === 'copper' ? ('铜价档 ' + (p.ref != null ? p.ref : '—')) : ('铅价档 ' + (p.band != null ? p.band : '—'))),
                    showCancel: false, confirmText: '知道了'
                  });
                  self.loadLivePrice();
                }).catch(function () {
                  wx.hideLoading(); self.setData({ liveUploadBusy: false });
                  wx.showToast({ title: '上传处理失败', icon: 'none' });
                });
              },
              fail: function () { wx.hideLoading(); self.setData({ liveUploadBusy: false }); wx.showToast({ title: '上传价表文件失败', icon: 'none' }); }
            });
          },
          fail: function () { wx.hideLoading(); self.setData({ liveUploadBusy: false }); wx.showToast({ title: '临时文件写入失败', icon: 'none' }); }
        });
      },
      fail: function () { wx.hideLoading(); self.setData({ liveUploadBusy: false }); wx.showToast({ title: '读取文件失败', icon: 'none' }); }
    });
  },
  // v1.8.135：按当前价库 + 当日铜/铅价，把网线/电池商品价格立刻同步一次
  onDynProductsSync() {
    if (this.data.liveUploadBusy) return;
    const that = this;
    this.setData({ liveUploadBusy: true });
    wx.showLoading({ title: '同步铜缆/光缆/电池商品价…', mask: true });
    Promise.resolve(ai.livePriceSyncProducts()).then(function (r) {
      wx.hideLoading(); that.setData({ liveUploadBusy: false });
      if (!r || !r.success) { wx.showModal({ title: '同步未完成', content: (r && r.errMsg) || '请稍后重试', showCancel: false }); return; }
      wx.showToast({ title: '新增 ' + (r.created || 0) + ' · 更新 ' + (r.updated || 0) + ' · 未变 ' + (r.unchanged || 0), icon: 'none', duration: 2500 });
      that.loadLivePrice();
    }).catch(function () { wx.hideLoading(); that.setData({ liveUploadBusy: false }); wx.showToast({ title: '同步失败', icon: 'none' }); });
  },
  onLiveCopperInput(e) { this.setData({ liveCopperInput: (e && e.detail && e.detail.value) || '' }); },
  onLiveLeadInput(e) { this.setData({ liveLeadInput: (e && e.detail && e.detail.value) || '' }); },
  onLivePriceSet(e) {
    if (this.data.livePriceBusy) return;
    const copper = this.data.liveCopperInput.trim();
    const lead = this.data.liveLeadInput.trim();
    const clear = !!(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.clear);
    if (!clear && !copper && !lead) { wx.showToast({ title: '请输入当日 1#铜价或 1#铅价', icon: 'none' }); return; }
    const that = this;
    this.setData({ livePriceBusy: true });
    Promise.resolve(ai.livePriceSet({ copper: copper, lead: lead, clear: clear })).then(function (r) {
      that.setData({ livePriceBusy: false });
      if (!r || !r.success) { wx.showToast({ title: (r && r.errMsg) || '设定失败', icon: 'none' }); return; }
      wx.showToast({ title: clear ? '已恢复自动抓取' : '当日金属价已设定', icon: 'success' });
      that.loadLivePrice();
    }).catch(function () { that.setData({ livePriceBusy: false }); });
  },
  onLivePriceRefresh() {
    if (this.data.livePriceBusy) return;
    const that = this;
    this.setData({ livePriceBusy: true });
    wx.showLoading({ title: '抓取今日铜/铅价…', mask: true });
    Promise.resolve(ai.livePriceRefresh()).then(function (r) {
      wx.hideLoading(); that.setData({ livePriceBusy: false });
      if (!r || !r.success) { wx.showToast({ title: (r && r.live && r.live.stale) ? '在线抓取失败，已沿用缓存' : '刷新失败，请手工设定', icon: 'none' }); that.loadLivePrice(); return; }
      wx.showToast({ title: '今日价已刷新', icon: 'success' });
      that.loadLivePrice();
    }).catch(function () { wx.hideLoading(); that.setData({ livePriceBusy: false }); });
  },
  // v1.8.130：干净基线状态（仅超管）
  loadCleanBase() {
    const that = this;
    Promise.resolve(ai.cleanBaseStatus()).then(function (r) {
      if (!r || !r.success) { that.setData({ baseReady: true }); return; }
      const patch = { cleanBaseOn: !!r.enabled, cleanCounts: r.counts || {}, cleanPackVersion: r.packVersion || '', baseReady: true };
      // v1.8.134：开启内置基线后不再显示「上传维护 / 自动学习」—— 停在知识条目，维护走「系统维护」弹层
      if (r.enabled && that.data.kbTab === 'upload') patch.kbTab = 'list';
      that.setData(patch);
      if (that._wantMaintain) { that._wantMaintain = false; that.openSyn(); }
    }).catch(function () { that.setData({ baseReady: true }); });
  },
  onToggleCleanBase(e) {
    if (this.data.cleanBaseSaving) return;
    const val = !!(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.on !== false);
    const that = this;
    this.setData({ cleanBaseSaving: true });
    Promise.resolve(ai.cleanBaseSet(val)).then(function (r) {
      that.setData({ cleanBaseSaving: false });
      if (!r || !r.success) { wx.showToast({ title: (r && r.errMsg) || '设置失败', icon: 'none' }); return; }
      that.setData({ cleanBaseOn: !!r.enabled });
      wx.showToast({ title: val ? '干净基线已开启' : '干净基线已关闭', icon: 'success' });
      if (val) that.loadCleanBase();
    }).catch(function () { that.setData({ cleanBaseSaving: false }); });
  },
  onCleanBaseImport() {
    if (this.data.cleanBusy) return;
    const that = this;
    this.setData({ cleanBusy: true });
    wx.showLoading({ title: '导入内置配单知识与技能…', mask: true });
    Promise.resolve(ai.cleanBaseImport()).then(function (r) {
      wx.hideLoading(); that.setData({ cleanBusy: false });
      if (!r || !r.success) { wx.showToast({ title: (r && r.errMsg) || '导入失败', icon: 'none' }); return; }
      wx.showToast({ title: '技能 ' + (r.skillsAdded + r.skillsUpdated) + ' · 知识 ' + (r.knowledgeAdded + r.knowledgeUpdated), icon: 'none', duration: 2500 });
      that.loadCleanBase();
    }).catch(function () { wx.hideLoading(); that.setData({ cleanBusy: false }); });
  },
  onCleanBaseWipe() {
    if (this.data.cleanBusy) return;
    const that = this;
    wx.showModal({
      title: '清空全部旧知识与规则？',
      content: '将先自动备份到云端，再清空规则库、知识库、技能库、记忆与同义词等全部 AI 学习内容（不影响商品、订单、对话记录）。清空后请立刻点「导入 / 升级内置包」。',
      confirmText: '继续',
      confirmColor: '#DC2626',
      success: function (r1) {
        if (!r1.confirm) return;
        wx.showModal({
          title: '再次确认',
          content: '确认清空？清空后 AI 将不再受原规则影响，只按内置配单知识技能配单。',
          confirmText: '确认清空',
          confirmColor: '#DC2626',
          success: function (r2) {
            if (!r2.confirm) return;
            that.setData({ cleanBusy: true });
            wx.showLoading({ title: '备份并清空…', mask: true });
            Promise.resolve(ai.cleanBaseWipe()).then(function (r) {
              wx.hideLoading(); that.setData({ cleanBusy: false });
              if (!r || !r.success) { wx.showToast({ title: (r && r.errMsg) || '清空失败', icon: 'none' }); return; }
              wx.showToast({ title: '已清空 ' + (r.totalRemoved || 0) + ' 条，备份 ' + (r.backupId || ''), icon: 'none', duration: 3000 });
              that.loadCleanBase();
            }).catch(function () { wx.hideLoading(); that.setData({ cleanBusy: false }); });
          }
        });
      }
    });
  },
  // v1.8.24：自动学习总开关 —— 关闭后 AI 不再学新同义叫法/不写学习日志/不生成纠偏建议（既有沉淀照常生效）
  onToggleAutoLearn(e) {
    const that = this;
    if (this.data.autoLearnSaving) return;
    const val = !!(e && e.detail && e.detail.value);
    this.setData({ autoLearnSaving: true });
    Promise.resolve(ai.autoLearnSwitch(val)).then(function (r) {
      that.setData({ autoLearnSaving: false });
      if (r && r.success) {
        that.setData({ autoLearnOn: r.enabled !== false });
        wx.showToast({ title: r.enabled !== false ? '自动学习已开启' : '自动学习已关闭', icon: 'success' });
      } else {
        that.setData({ autoLearnOn: !val });
        wx.showToast({ title: (r && r.errMsg) || '设置失败', icon: 'none' });
      }
    }).catch(function () {
      that.setData({ autoLearnSaving: false, autoLearnOn: !val });
      wx.showToast({ title: '网络异常', icon: 'none' });
    });
  },
  onSynTerm(e) { this.setData({ synTerm: e.detail.value }); },
  onSynGroup(e) { this.setData({ synGroup: e.detail.value }); },
  addSyn() {
    const that = this;
    const term = String(this.data.synTerm || '').trim();
    const group = String(this.data.synGroup || '').split(/[,，、|↔]/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (!term || !group.length) { wx.showToast({ title: '请填写标准词与同义词', icon: 'none' }); return; }
    this.setData({ synAdding: true });
    Promise.resolve(ai.synAdd(term, group)).then(function (r) {
      that.setData({ synAdding: false });
      if (r && r.success) { that.setData({ synTerm: '', synGroup: '' }); that.loadSyn(); wx.showToast({ title: '已保存', icon: 'success' }); }
      else wx.showToast({ title: (r && r.errMsg) || '保存失败', icon: 'none' });
    }).catch(function () { that.setData({ synAdding: false }); wx.showToast({ title: '网络异常', icon: 'none' }); });
  },
  removeSyn(e) {
    const that = this;
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id) return;
    wx.showModal({
      title: '删除这条自动学习的同义叫法？',
      content: '删除后 AI 不再把这两个叫法当作同义，之后可重新学习或手动再添加。',
      success: function (res2) {
        if (!res2.confirm) return;
        Promise.resolve(ai.synRemove(id)).then(function (r) {
          if (r && r.success) { that.loadSyn(); wx.showToast({ title: '已删除', icon: 'success' }); }
          else wx.showToast({ title: (r && r.errMsg) || '删除失败', icon: 'none' });
        }).catch(function () { wx.showToast({ title: '网络异常', icon: 'none' }); });
      }
    });
  },
  // ── v1.8.11：知识沉淀审阅（待审堆叠卡左右滑 + 历史记录留存；小程序知识库 kbbase 不参与） ──
  loadPendingCounts() {
    const that = this;
    if (!this.data.canGlobal && !this.data.canCompany) return;
    Promise.resolve(ai.kbPendingCount()).then(function (r) {
      if (!r || !r.success) return;
      that.setData({
        globalPendingCount: Number(r.globalCount) || 0,
        companyPendingCount: Number(r.companyCount) || 0
      });
    }).catch(function () {});
  },
  openReview(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    let sc = ds.s || (this.data.scope === 'company' ? 'company' : 'global');
    if (sc !== 'company') sc = 'global';
    if (sc === 'global' && !this.data.canGlobal && this.data.canCompany) sc = 'company';
    if (sc === 'company' && !this.data.canCompany) sc = this.data.canGlobal ? 'global' : sc;
    this.setData({ reviewOpen: true, reviewScope: sc, reviewMode: 'pending', touchStyle: '', dragDx: 0, reviewHistory: [], reviewOpenStyle: 'overflow: hidden;' });
    this.loadReviewPending();
    this.loadReviewHistory();
  },
  closeReview() {
    this.setData({ reviewOpen: false, touchStyle: '', dragDx: 0, reviewOpenStyle: '' });
    this.loadPendingCounts();
  },
  switchReviewScope(e) {
    const sc = e.currentTarget.dataset.s === 'company' ? 'company' : 'global';
    if (sc === this.data.reviewScope) return;
    if (sc === 'global' && !this.data.canGlobal) return;
    if (sc === 'company' && !this.data.canCompany) return;
    this.setData({ reviewScope: sc, reviewCards: [], reviewHistory: [], touchStyle: '', dragDx: 0 });
    this.loadReviewPending();
    this.loadReviewHistory();
  },
  setReviewMode(e) {
    const m = e.currentTarget.dataset.m === 'history' ? 'history' : 'pending';
    this.setData({ reviewMode: m });
    if (m === 'history') this.loadReviewHistory();
    else this.loadReviewPending();
  },
  async loadReviewPending() {
    const that = this;
    const sc = this.data.reviewScope;
    this.setData({ reviewLoading: true });
    try {
      const r = await ai.kbPendingList({ scope: sc, mode: 'pending', skip: 0, limit: 50 });
      if (this.data.reviewScope !== sc) return;
      if (r && r.success) {
        this._pendingPool = (r.items || []).map(function (x) { return Object.assign({}, x, { id: String(x.id || x._id) }); });
        this.setData({
          reviewCards: this._pendingPool.slice(0, 3),
          reviewPendingShown: this._pendingPool.length,
          touchStyle: '', dragDx: 0,
          pendingScopeCount: Number(r.pendingCount) || 0
        });
      } else if (r && r.errMsg) {
        wx.showToast({ title: String(r.errMsg).slice(0, 14), icon: 'none' });
      }
    } catch (e) {
      wx.showToast({ title: '网络异常，稍后重试', icon: 'none' });
    } finally {
      if (this.data.reviewScope === sc) this.setData({ reviewLoading: false });
    }
  },
  async loadReviewHistory() {
    const sc = this.data.reviewScope;
    try {
      const r = await ai.kbPendingList({ scope: sc, mode: 'history', skip: 0, limit: 50 });
      if (this.data.reviewScope !== sc) return;
      if (r && r.success) this.setData({ reviewHistory: r.items || [], reviewHistoryMore: !!r.hasMore });
    } catch (e) {}
  },
  _doReviewDecision(approve) {
    const that = this;
    const top = (this.data.reviewCards || [])[0];
    if (!top || this.data.reviewActing) return;
    this.setData({
      reviewActing: true,
      touchStyle: 'transition: transform 0.22s ease, opacity 0.22s ease; transform: translateX(' + (approve ? 820 : -820) + 'px) rotate(' + (approve ? 14 : -14) + 'deg); opacity: 0;'
    });
    const t0 = Date.now();
    Promise.resolve(ai.confirmLearn(top.id, approve)).then(async function (res) {
      const dt = Date.now() - t0;
      if (dt < 240) await new Promise(function (r) { setTimeout(r, 240 - dt); });
      if (!res || !res.success) {
        that.setData({ reviewActing: false, touchStyle: '', dragDx: 0 });
        wx.showToast({ title: String((res && res.errMsg) || '处理失败').slice(0, 16), icon: 'none' });
        return;
      }
      that._pendingPool = (that._pendingPool || []).filter(function (x) { return String(x.id) !== String(top.id); });
      const pool = that._pendingPool;
      that.setData({
        reviewCards: pool.slice(0, 3),
        reviewPendingShown: pool.length,
        reviewActing: false, touchStyle: '', dragDx: 0
      });
      wx.showToast({ title: approve ? '已采用写入知识库' : '已丢弃（记录已留存）', icon: 'none', duration: 1400 });
      that.loadPendingCounts();
      that.loadReviewHistory();
    }).catch(function () {
      that.setData({ reviewActing: false, touchStyle: '', dragDx: 0 });
      wx.showToast({ title: '操作失败，请检查网络后重试', icon: 'none' });
    });
  },
  onReviewBtn(e) {
    const approve = e.currentTarget.dataset.approve === 'true' || e.currentTarget.dataset.approve === true;
    this._doReviewDecision(approve);
  },
  // 手势：右滑采用写入、左滑丢弃；竖向滑动不拦截；setData 仅在位移变化 ≥4px 时触发
  onCardTouchStart(e) {
    if (this.data.reviewActing) return;
    if (Number((e.currentTarget.dataset || {}).idx || 0) !== 0) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    this._sw = { x: t.clientX, y: t.clientY, dx: 0, active: true, horizontal: false, lastSet: 0 };
  },
  onCardTouchMove(e) {
    const sw = this._sw;
    if (!sw || !sw.active || this.data.reviewActing) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    const dx = t.clientX - sw.x, dy = t.clientY - sw.y;
    if (!sw.horizontal) {
      if (Math.abs(dx) < 10) return;
      if (Math.abs(dy) > Math.abs(dx)) { sw.active = false; return; }
      sw.horizontal = true;
    }
    sw.dx = dx;
    if (Math.abs(dx - sw.lastSet) >= 4) {
      sw.lastSet = dx;
      this.setData({
        touchStyle: 'transition: none; transform: translateX(' + dx.toFixed(0) + 'px) rotate(' + (dx * 0.045).toFixed(1) + 'deg);',
        dragDx: dx
      });
    }
  },
  onCardTouchEnd() {
    const sw = this._sw;
    if (!sw) return;
    sw.active = false;
    const dx = sw.dx || 0;
    this._sw = null;
    if (Math.abs(dx) >= 90) this._doReviewDecision(dx > 0);
    else this.setData({ touchStyle: '', dragDx: 0 });
  },


  // v1.6.25：从本机恢复导入任务 —— 全部任务都展示（列表），再拉最新进度并继续轮询
  restoreImportJobs() {
    const jobs = this.loadImportJobs();
    if (!jobs.length) return;
    if (this._importWatching) return;      // 防重入（onLoad + onShow 同时触发）
    // 先展示所有任务（按提交顺序）
    const view = jobs.map(function (j) {
      return { taskId: j.taskId, name: j.name || '文件', mode: j.mode || 'parse', state: 'queued', total: 0, written: 0, skipped: 0, failed: 0, pct: 0 };
    });
    this.setData({ importJobs: view });
    this.watchImport(jobs);
  },

  // v1.6.126：读取「文件上传记录」—— 列出本人最近的导入任务，标出哪些学完、哪些没学完/失败
  async loadKbUploadList() {
    try {
      const r = await ai.kbImportList(this.data.scope || '', { limit: 30 });
      if (r && r.success) {
        const list = r.items || [];
        const miss = list.filter(function (x) { return x && !x.complete; }).length;
        this.setData({ kbUploadList: list, kbMissCount: miss, allUploadsDone: miss === 0 });
      }
    } catch (e) {}
  },
  // v1.6.126：点顶部提示条 → 切到「上传维护」看上传记录
  goUploadTab() { this.setData({ kbTab: 'upload' }); try { this.loadKbUploadList(); } catch (e) {} },

  // v1.6.126：对没学完的任务点「补学」→ kbImportResume(fill: taskId)
  async resumeUpload(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    try {
      const r = await ai.kbImportResume(id, { fill: true });
      if (r && r.success) {
        wx.showToast({ title: '已开始补学（已写入的不会重复）', icon: 'none', duration: 2200 });
        await this.loadKbUploadList();
        // 把它加进「正在处理」列表继续看进度
        const item = (this.data.kbUploadList || []).filter(function (x) { return x && x.taskId === id; })[0];
        if (item) {
          const jobs = this.loadImportJobs();
          if (!jobs.some(function (j) { return j && j.taskId === id; })) {
            jobs.push({ taskId: id, name: item.name, mode: item.mode });
            this.saveImportJobs(jobs);
          }
          let cur = (this.data.importJobs || []).slice();
          cur.push({ taskId: id, name: item.name, mode: item.mode, state: 'queued', total: item.total || 0, written: 0, skipped: 0, failed: 0, pct: item.pct || 0 });
          this.setData({ importJobs: cur });
          this.watchImport([{ taskId: id, name: item.name, mode: item.mode }]);
        }
      } else wx.showToast({ title: (r && r.errMsg) || '补学失败', icon: 'none' });
    } catch (err) { wx.showToast({ title: (err && err.message) || '网络异常', icon: 'none' }); }
  },
  // v1.6.126：取消上传记录里的任务
  async cancelUpload(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    try {
      const r = await ai.kbImportCancel(id);
      if (r && r.success) { wx.showToast({ title: '已取消', icon: 'none' }); await this.loadKbUploadList(); }
    } catch (err) {}
  },

  // v1.6.20：后台解析可能一小会儿没进展（离开页面轮询停了）→ onShow 时补拉一次并继续轮询
  resumeImportJobs() {
    if (this._importWatching) return;      // 已在轮询，不重复起
    const jobs = this.loadImportJobs();
    if (!jobs.length) return;
    this.restoreImportJobs();
  },

  goBack() { wx.navigateBack({ delta: 1 }); },
  noop() {},

  // v1.6.81：服务端分页 —— 一次只拉一页（默认 60 条），滚到底 loadMore；
  //   原来 fetchKbAll 翻完所有分页（3000 条 = 30 页串行）经常 >3s → 客户端硬超时「响应超时（客户端 3 秒上限）」。
  async load(opts) {
    opts = opts || {};
    const silent = !!opts.silent;
    const append = !!opts.append;
    const skip = append ? (this.data.kbSkip || 0) : 0;
    if (!append) this.setData({ kbLoading: true });
    try {
      const r = await ai.kbList(this.data.scope, { skip: skip, limit: this.data.kbPageSize || 60, kw: this.data.kw || '' });
      if (r && r.success) {
        const allow = !!(r.kbSwitch && r.kbSwitch.allowCompanyUpload === true); // v1.6.53：默认关闭，仅显式 true 放行
        // v1.6.18：给每个条目算可见范围展示文案（全员可见 / 经销商、工程商…）
        const names = { visitor: '访客', wholesaler: '工程商', dealer: '经销商' };
        const norm = function (it) {
          const vr = Array.isArray(it.visibleRoles) ? it.visibleRoles : [];
          const isAll = !vr.length || vr.length >= 3;
          const text = isAll ? '全员可见' : ['visitor', 'wholesaler', 'dealer'].filter(function (k) { return vr.indexOf(k) >= 0; }).map(function (k) { return names[k]; }).join('、');
          return Object.assign({}, it, { visibleText: text, isAll: isAll });
        };
        const pageItems = (r.items || []).map(norm);
        const merged = append ? (this.data.items || []).concat(pageItems) : pageItems;
        // v1.6.86：总数以服务端 count 为准（-1 表示未 provide，向后兼容；此时 append 沿用旧总数）
        const total = (typeof r.total === 'number' && r.total >= 0) ? r.total : (append ? (this.data.kbTotal || 0) : ((pageItems.length) + (r.hasMore ? 1 : 0)));
        const hasMore = !!r.hasMore;
        // canUpload：公司 scope 看开关（+公司管理员身份）；全局 scope 不受开关影响
        // v1.6.126：有任务在跑/刚上传完 → 顺便刷新上传记录（让「哪些没学完」一目了然）
        try { if (this.data.kbTab === 'upload') this.loadKbUploadList(); } catch (eL) {}
        this.setData({
          items: merged, companyName: r.companyName || '',
          filtered: this._filter(merged, this.data.kw),
          allowCompanyUpload: allow,
          canUpload: this.data.scope !== 'company' || (!!(r.canEdit) && allow),
          kbTotal: total, kbHasMore: hasMore, kbSkip: skip + pageItems.length, kbLoading: false
        });
      } else {
        this.setData({ kbLoading: false });
        if (!silent) wx.showToast({ title: (r && r.errMsg) || '加载失败', icon: 'none' });
      }
    } catch (e) {
      this.setData({ kbLoading: false });
      if (!silent) wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' });
    }
  },
  loadMore() {
    if (this.data.kbLoading || !this.data.kbHasMore) return;
    this.load({ append: true, silent: true });
  },
  onReachBottom() { this.loadMore(); },

  _filter(items, kw) {
    const k = String(kw || '').trim().toLowerCase();
    if (!k) return items;
    return items.filter(function (it) {
      return (it.title || '').toLowerCase().indexOf(k) >= 0 || (it.content || '').toLowerCase().indexOf(k) >= 0 || (it.tags || []).join(',').toLowerCase().indexOf(k) >= 0;
    });
  },

  onKw(e) {
    const v = e.detail.value;
    this.setData({ kw: v });
    // v1.6.81：关键词交给服务端查（本地只有当前这一页，过滤会「明明有却搜不到」）
    if (this._kwTimer) clearTimeout(this._kwTimer);
    const that = this;
    this._kwTimer = setTimeout(function () { that.load({ silent: true }); }, 300);
  },

  // v1.6.16：超管开关「允许公司上传自己的知识库」
  async onToggleCompanyUpload(e) {
    if (this.data.savingSwitch) return;
    const on = !!(e && e.detail && e.detail.value);
    this.setData({ savingSwitch: true });
    try {
      const r = await ai.kbSwitch(on);
      if (r && r.success) {
        this.setData({ allowCompanyUpload: !!r.allowCompanyUpload, savingSwitch: false });
        wx.showToast({ title: on ? '已开放公司上传' : '已关闭公司上传', icon: 'none' });
      } else {
        this.setData({ savingSwitch: false });
        // 回滚开关显示
        this.setData({ allowCompanyUpload: !on });
        wx.showToast({ title: (r && r.errMsg) || '设置失败', icon: 'none' });
      }
    } catch (err2) {
      this.setData({ savingSwitch: false, allowCompanyUpload: !on });
      wx.showToast({ title: (err2 && err2.message) || '网络异常', icon: 'none' });
    }
  },

  // v1.6.106：小程序知识库 —— 同步「小程序商品库」的型号/参数（增量：新品新增、改参数更新、没变跳过）
  async syncProducts() {
    if (this.data.syncing) return;
    this.setData({ syncing: true });
    wx.showLoading({ title: '同步商品库…', mask: true });
    try {
      // v1.6.113：同步改为后台任务 —— 发起 → 拿到 taskId → 轮询 kbImportPoll 直到 done（不再同步等 45s 触发 3 秒超时）
      const st = await ai.kbSyncProducts({});
      if (!st || !st.success || !st.taskId) { wx.hideLoading(); wx.showModal({ title: '同步失败', content: (st && st.errMsg) || '请稍后重试', showCancel: false }); this.setData({ syncing: false }); return; }
      const taskId = st.taskId;
      let result = null;
      for (let round = 0; round < 300; round++) {   // 最多等 ~5 分钟
        await new Promise(function (r) { setTimeout(r, 800); });
        let pr = null;
        try { pr = await ai.kbImportPoll(taskId); } catch (ePl) { pr = null; }
        if (!pr) continue;
        if (pr.status === 'done') { result = pr.result || {}; break; }
        if (pr.status === 'error' || pr.status === 'missing') { wx.hideLoading(); wx.showModal({ title: '同步失败', content: pr.error || '同步中断，请重试', showCancel: false }); this.setData({ syncing: false }); try { await this.load(); } catch (eL) {} return; }
      }
      wx.hideLoading();
      if (result) {
        wx.showToast({ title: '商品库已同步：新增 ' + (result.written || 0) + '，更新 ' + (result.updated || 0) + '，跳过 ' + (result.skipped || 0) + (result.failed ? '，失败 ' + result.failed : ''), icon: 'none', duration: 3200 });
      } else {
        wx.showToast({ title: '同步仍在后台进行，稍后回来查看', icon: 'none', duration: 2600 });
      }
      this.setData({ syncing: false });
      await this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '同步失败：' + ((e && e.message) || '网络异常').slice(0, 30), icon: 'none' });
      this.setData({ syncing: false });
    }
  },

  openAdd() {
    if (this.data.scope === 'company' && !this.data.canUpload) {
      wx.showToast({ title: '公司知识库上传暂未开放，请联系超级管理员开启', icon: 'none' });
      return;
    }
    this.setData({ editing: true, editId: '', form: { title: '', content: '', tags: '' } });
  },
  openEdit(e) {
    if (this.data.scope === 'company' && !this.data.canUpload) {
      wx.showToast({ title: '公司知识库上传暂未开放，请联系超级管理员开启', icon: 'none' });
      return;
    }
    const id = e.currentTarget.dataset.id;
    const it = (this.data.items || []).find(function (x) { return x.id === id; });
    if (!it) return;
    // v1.6.18：编辑时带出该条目的可见范围（缺省/3个=全员可见）
    const vr = Array.isArray(it.visibleRoles) && it.visibleRoles.length ? it.visibleRoles : ['visitor', 'wholesaler', 'dealer'];
    const sel = { visitor: vr.indexOf('visitor') >= 0, wholesaler: vr.indexOf('wholesaler') >= 0, dealer: vr.indexOf('dealer') >= 0 };
    this.setData(Object.assign({ editing: true, editId: id, form: { title: it.title || '', content: it.content || '', tags: (it.tags || []).join(',') }, roleSel: sel }, this.roleMeta(sel)));
  },
  closeAdd() { this.setData({ editing: false }); },
  onForm(e) { this.setData({ ['form.' + e.currentTarget.dataset.f]: e.detail.value }); },

  async saveItem() {
    if (this.data.busy) return;
    const f = this.data.form;
    const title = String(f.title || '').trim();
    const content = String(f.content || '').trim();
    if (!title || !content) { wx.showToast({ title: '标题和内容必填', icon: 'none' }); return; }
    const tags = String(f.tags || '').split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean);
    this.setData({ busy: true });
    wx.showLoading({ title: '保存中…' });
    try {
      const pickRoles = ['visitor', 'wholesaler', 'dealer'].filter((k) => this.data.roleSel[k]);
      if (!pickRoles.length) { wx.hideLoading(); wx.showToast({ title: '请至少选择一种可见身份', icon: 'none' }); this.setData({ busy: false }); return; }
      const r = this.data.editId
        ? await ai.kbUpdate(this.data.editId, { title: title, content: content, tags: tags, visibleRoles: pickRoles })
        : await ai.kbAdd(this.data.scope, { title: title, content: content, tags: tags, visibleRoles: pickRoles });
      wx.hideLoading();
      if (r && r.success) {
        wx.showToast({ title: '已保存', icon: 'success' });
        this.setData({ editing: false });
        await this.load();
      } else {
        wx.showModal({ title: '保存失败', content: (r && r.errMsg) || '请重试', showCancel: false });
      }
    } catch (e) { wx.hideLoading(); wx.showModal({ title: '保存失败', content: (e && e.message) || '网络异常', showCancel: false }); }
    finally { this.setData({ busy: false }); }
  },

  // ===== v1.6.23：导出知识库导入模板（xlsx，放批量导入旁边） =====
  exportTemplate() {
    if (!XLSX) { wx.showToast({ title: '表格库未加载，稍后重试', icon: 'none' }); return; }
    try {
      const header = ['标题', '内容', '标签', '可见范围'];
      const samples = [
        ['胜为 电信级 SC-SC 单模单芯 3米 光纤跳线 FSC-101X',
         '电信级光纤跳线 SC-SC UPC 单模单芯 9/125，A级纤芯 A级插芯，插损≤0.2dB，回损≥50dB，重复性≤0.1dB，插拔次数≥1000次，黄色 低烟无卤 线径3mm，长度3米。',
         '光纤跳线,单模', '全员可见（或填：访客/工程商/经销商，多人称用逗号分隔）'],
        ['单模与多模光模块的区别',
         '单模：9/125μm 纤芯，传输距离远（10km 起），多用 1310nm/1550nm 激光器；多模：50/125 或 62.5/125，距离短（几百米），成本低。',
         '光模块,选型', '工程商,经销商']
      ];
      const aoa = [header].concat(samples);
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = [{ wch: 36 }, { wch: 60 }, { wch: 16 }, { wch: 28 }];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '知识库模板');
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fp = wx.env.USER_DATA_PATH + '/AI知识库导入模板.xlsx';
      const that = this;
      wx.getFileSystemManager().writeFile({
        filePath: fp, data: buf,
        success: function () {
          wx.showModal({
            title: '导出成功',
            content: '《AI知识库导入模板.xlsx》已生成。填好后到「📚 批量导入（直接解析）」上传即可；表头请保留：标题、内容、标签、可见范围。',
            showCancel: false,
            success: function () { that._saveOrOpen(fp, 'AI知识库导入模板.xlsx'); }
          });
        },
        fail: function () { wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
      });
    } catch (e) { wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
  },

  _saveOrOpen(filePath, name) {
    const openDoc = function () {
      wx.openDocument({ filePath: filePath, fileType: 'xlsx', showMenu: true, fail: function () { wx.showToast({ title: '打开失败，请用真机 / PC 微信重试', icon: 'none' }); } });
    };
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({ filePath: filePath, success: function () { wx.showToast({ title: '已保存：' + (name || '表格'), icon: 'success' }); }, fail: openDoc });
    } else { openDoc(); }
  },

  // ===== 批量导入（v1.6.17）：先上传 → 后台解析写入（不再截断 80 条、不用等解析完） =====
  // v1.6.21：mode='ai' 时交给模型学习拆条（任何格式都能懂）；默认按表头/文本直接解析
  batchImport(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    // v1.6.102：'quick' 极速学习（按行拆条直接写，秒级完成）；'ai' 模型增强学习；默认 'parse' 直接解析
    const mode = ds.mode === 'ai' ? 'ai' : (ds.mode === 'quick' ? 'quick' : 'parse');
    // v1.6.16：公司 scope + 开关关闭 → 不许批量导入
    if (this.data.scope === 'company' && !this.data.canUpload) {
      wx.showToast({ title: '公司知识库上传暂未开放，请联系超级管理员开启', icon: 'none' });
      return;
    }
    const that = this;
    wx.chooseMessageFile({
      count: 8,
      type: 'file',
      // v1.6.24：支持压缩包（zip）—— 解压后逐文件解析/学习
      extension: ['txt', 'md', 'csv', 'xlsx', 'xls', 'pdf', 'docx', 'doc', 'zip'],
      success: async function (res) {
        const files = res.tempFiles || [];
        if (!files.length) return;
        wx.showLoading({ title: '上传中…', mask: true });
        const started = [];
        const failed = [];
        let alreadyLearnedN = 0, resumedN = 0;
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const name = f.name || '文件';
          const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || 'bin';
          try {
            const up = await wx.cloud.uploadFile({ cloudPath: 'ai/kb/' + Date.now() + '-' + i + '.' + ext, filePath: f.path });
            const hash = (name || '') + '|' + ((f.size != null) ? f.size : '') + '|' + ((f.time != null) ? f.time : '');
            const r = mode === 'ai'
              ? await ai.kbImportStart(up.fileID, name, that.data.scope, mode)
              : await ai.kbImportStart(up.fileID, name, that.data.scope, mode, { unitsHash: hash });
            if (r && r.success && r.taskId) {
              // v1.6.120：alreadyLearned（同名同模式已学过）不静默 —— 记下来提示；resumed（断点续跑）照常加入进度
              if (r.alreadyLearned) alreadyLearnedN++;
              else { started.push({ taskId: r.taskId, name: name, mode: mode }); if (r.resumed) resumedN++; }
            }
            else failed.push(name + ((r && r.errMsg) ? '（' + r.errMsg + '）' : '（提交失败）'));
          } catch (e) { failed.push(name + '（上传失败）'); }
        }
        wx.hideLoading();
        if (failed.length) wx.showModal({ title: '部分文件未提交', content: failed.slice(0, 5).join('\n'), showCancel: false });
        if (!started.length) {
          if (alreadyLearnedN > 0) wx.showModal({ title: '已学过', content: alreadyLearnedN + ' 个文件之前学过、这次不重复学习。\n如果之前只学了一部分（例如 2000/2505 条），重新上传会自动补学缺失的条目。', showCancel: false });
          return;
        }
        if (alreadyLearnedN > 0) wx.showToast({ title: alreadyLearnedN + ' 个文件已学过、已跳过', icon: 'none', duration: 2000 });
        else if (resumedN > 0) wx.showToast({ title: resumedN + ' 个文件从中断处继续学习', icon: 'none', duration: 2200 });
        else wx.showToast({ title: mode === 'quick' ? '已提交，极速学习中…' : (mode === 'ai' ? '已提交，AI 学习中…' : (started.length > 1 ? ('已提交 ' + started.length + ' 个文件，后台解析中') : '已上传，后台解析中')), icon: 'none', duration: 1800 });
        // v1.6.19：任务存本机 → 出去再进来也能恢复进度条
        // v1.6.25：新任务与「进行中」的旧任务并存，按数组展示（互不覆盖）
        const prevJobs = that.loadImportJobs();
        const mergedJobs = prevJobs.concat(started);
        that.saveImportJobs(mergedJobs);
        // 先把新任务加入视图（状态 queued），让用户立刻看到「已提交、排队中」
        let curJobs = that.data.importJobs || [];
        started.forEach(function (j) {
          curJobs = upsertJob(curJobs, { taskId: j.taskId, name: j.name, mode: j.mode || 'parse', state: 'queued', total: 0, written: 0, skipped: 0, failed: 0, pct: 0 });
        });
        that.setData({ importJobs: curJobs });
        that.watchImport(started);
      }
    });
  },

  // 轮询后台导入任务进度：v1.6.25 多个任务并行，各自更新自己那条（互不覆盖）
  // 完成/失败/丢失后从列表移除并刷新知识条目列表
  watchImport(jobs) {
    const that = this;
    this._importWatching = true;
    // v1.6.78：卸载/页面销毁后旧轮询链必须自动退出（否则切走页面后 setTimeout(tick) 仍在跑 → 反复 kbImportPoll → 3 秒超时）
    const gen = (this._watchGen = (this._watchGen || 0) + 1);
    const dead = function () { return that._watchGen !== gen || that._dead; };
    const list = (jobs || []).slice();
    let remain = list.length;
    // 每个任务一条「本地刷新」：只改自己那一条
    const updateOne = function (taskId, patch) {
      const arr = (that.data.importJobs || []).slice();
      const i = arr.findIndex(function (x) { return x && x.taskId === taskId; });
      if (i >= 0) arr[i] = Object.assign({}, arr[i], patch);
      that.setData({ importJobs: arr });
    };
    const removeOne = function (taskId) {
      const arr = (that.data.importJobs || []).filter(function (x) { return x && x.taskId !== taskId; });
      that.setData({ importJobs: arr });
    };
    const finishOne = function (job) {
      remain--;
      if (remain <= 0) that._importWatching = false;
      that.clearImportJob(job.taskId);
      removeOne(job.taskId);
    };
    list.forEach(function (job) {
      const tick = async function () {
        if (dead()) return;
        try {
          const r = await ai.kbImportPoll(job.taskId);
          if (dead()) return;
          if (r && r.status === 'done') {
            const res = r.result || {};
            finishOne(job);
            // v1.6.125：写入 + 跳过 + 失败 < 总数 → 提示有漏写；重传同名会自动补学
            const totN = Number(res.total) || 0;
            const covN = (Number(res.written) || 0) + (Number(res.skipped) || 0) + (Number(res.failed) || 0);
            const missN = totN > 0 ? Math.max(0, totN - covN) : 0;
            if (missN > 0) wx.showModal({ title: '有 ' + missN + ' 条没写入', content: job.name + '：共 ' + totN + ' 条，写入 ' + (res.written || 0) + ' 条，跳过 ' + (res.skipped || 0) + ' 条，失败 ' + (res.failed || 0) + ' 条。\n重新上传同一份文件会自动补学缺失的条目（已写入的不会重复）。', showCancel: false });
            else wx.showToast({ title: job.name + ' 导入 ' + (res.written || 0) + ' 条' + (res.skipped ? '，跳过 ' + res.skipped + ' 条' : ''), icon: 'none', duration: 2500 });
            await that.load({ silent: true });
            return;
          }
          if (r && r.status === 'error') {
            finishOne(job);
            wx.showModal({ title: '导入失败', content: job.name + '：' + ((r && r.error) || '解析失败'), showCancel: false });
            return;
          }
          if (!r || r.success === false) {
            // 云函数调用失败（-504003 超时 / 网络抖动）：不当作任务丢了，退避重试；累计多次才放弃
            job._fail = (job._fail || 0) + 1;
            if (job._fail > 40) {
              finishOne(job);
              wx.showModal({ title: '导入中断', content: job.name + '：后台任务暂时无法获取进度，请稍后回到本页重试', showCancel: false });
              return;
            }
            updateOne(job.taskId, { state: 'queued', lastError: (r && r.errMsg) || '网络波动，重试中…' });
            if (!dead()) setTimeout(tick, 4000);
            return;
          }
          if (r && r.status === 'missing') {
            finishOne(job);
            return;
          }
          // v1.6.31：pending 太久（云端没接上）→ 给一句提示，用户可点取消/重试
          if (r && r.pending) {
            job._pendN = (job._pendN || 0) + 1;
            if (job._pendN > 60) updateOne(job.taskId, { lastError: '云端队列繁忙，可稍候或点取消重新上传' });
          } else { job._pendN = 0; }
          // v1.6.31：已取消 → 从列表移除（不再轮询）
          if (r && (r.status === 'cancelled' || r.status === 'paused')) {
            if (r.status === 'cancelled') {
              finishOne(job);
              return;
            }
            // v1.6.78：★ paused 不再自动轮询（此前每 2.5s 无限 poll → 已暂停任务仍时不时撞 3 秒超时）。
            //   保留在列表显示「已暂停」；点「继续」时 resumeJob 重新 watchImport。
            const pgP = (r && r.progress) || {};
            updateOne(job.taskId, { state: 'paused', pct: jobPct(pgP), done: pgP.done || 0, total: pgP.total || 0, written: pgP.written || 0, skipped: pgP.skipped || 0, failed: pgP.failed || 0, model: pgP.model ? 1 : 0, pending: false, lastError: pgP.lastError || '' });
            remain--;
            if (remain <= 0) that._importWatching = false;
            return;
          }
          const pg = (r && r.progress) || {};
          // 更新这一条任务自己的进度（百分比 + 计数）
          // v1.6.29：AI 学习按 done/total（单元）算百分比；同时带上 lastError 供文案提示
          // v1.6.31：pending（云端排队中）/ lastBeat（最近心跳）
          // v1.6.44：★ 诊断 —— 全程 0 且没红字多半是「卡住了却没人报错」：连续 25 次轮询（≈30s）心跳没变化 → 写一句可读的卡住提示
          job._pollN = (job._pollN || 0) + 1;
          job._to = 0;   // v1.6.78：成功一次清零连续超时计数
          const hb = (r && (r.lastBeat || r.initedAt || r.createdAt)) || 0;
          if (hb && hb !== job._lastBeat) { job._lastBeat = hb; job._lastBeatAt = Date.now(); }
          if (!job._lastBeatAt) job._lastBeatAt = Date.now();
          const stalledSec = Math.round((Date.now() - job._lastBeatAt) / 1000);
          const started = !!(r && (r.initedAt || r.runner));
          let stalledTip = '';
          if (job._pollN > 25 && !started) stalledTip = '云端还没开始处理（建任务后 ' + Math.round((Date.now() - (r.createdAt || Date.now())) / 1000) + 's 无进展）。可能是云函数没有部署到最新版本，或云函数调用失败；请取消后重试';
          else if (job._pollN > 25 && stalledSec > 30) stalledTip = '已 ' + stalledSec + 's 没有新的进展（可能模型接口卡住或云函数被回收）。可取消后重新上传，或点暂停再继续';
          updateOne(job.taskId, {
            state: pg.state || 'queued', total: pg.total || 0, written: pg.written || 0,
            skipped: pg.skipped || 0, failed: pg.failed || 0, pct: jobPct(pg),
            done: pg.done || 0, model: pg.model ? 1 : 0, lastError: pg.lastError || stalledTip, processing: !!(r && r.processing),
            pending: !!(r && r.pending), lastBeat: hb, pollN: job._pollN, initedAt: (r && r.initedAt) || 0,
            // v1.6.86：续跑任务（中断后复用/继续）nextIndex 是真实已处理量，done 可能落后 → 用 max 兜底
            nextIndex: Number((r && r.nextIndex) || 0)
          });
          // running 时继续轮询（v1.6.29：kbImportPoll 已改为纯读；续跑由云端接力负责）
          if (!dead()) setTimeout(tick, 2400);
        } catch (e) {
          // v1.6.31：任务已被取消（列表里已移除）→ 停止轮询
          if (dead()) return;
          // v1.6.78：连续超时退避（2.5s 起翻倍，封顶 10s）；连续 6 次放弃并移除本机任务
          job._to = (job._to || 0) + 1;
          const stillIn = (that.data.importJobs || []).some(function (x) { return x && x.taskId === job.taskId; });
          if (!stillIn) return;
          if (job._to >= 6) {
            finishOne(job);
            wx.showModal({ title: '后台任务已中断', content: job.name + '：多次获取进度失败（连续 ' + job._to + ' 次）。已从列表移除；如需继续请重新上传。', showCancel: false });
            return;
          }
          setTimeout(tick, Math.min(10000, 2500 * Math.pow(2, job._to - 1)));
        }
      };
      tick();
    });
  },

  // ── v1.6.31：暂停 / 继续 / 取消 后台导入（AI 学习）任务 ──
  async pauseJob(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    try {
      const r = await ai.kbImportPause(id);
      if (r && r.success) {
        wx.showToast({ title: '已暂停', icon: 'none' });
        this._setJobState(id, 'paused');
      } else wx.showToast({ title: (r && r.errMsg) || '暂停失败', icon: 'none' });
    } catch (err) { wx.showToast({ title: (err && err.message) || '网络异常', icon: 'none' }); }
  },
  _setJobState(id, st) {
    const arr = (this.data.importJobs || []).slice();
    const i = arr.findIndex(function (x) { return x && x.taskId === id; });
    if (i >= 0) { arr[i] = Object.assign({}, arr[i], { state: st }); this.setData({ importJobs: arr }); }
  },
  async resumeJob(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    try {
      const r = await ai.kbImportResume(id);
      if (r && r.success) {
        // v1.6.124：卡住后点「继续」→ 云端重新起一跳接力
        wx.showToast({ title: r.status === 'paused' ? '已继续' : '已重新接力', icon: 'none' });
        this._setJobState(id, 'writing');
        // 若轮询没在跑（比如上一个任务被取消后 watch 停了），重新拉起来
        const still = (this.data.importJobs || []).some(function (x) { return x && x.taskId === id; });
        if (still && !this._importWatching) this.watchImport((this.data.importJobs || []).slice());
      } else wx.showToast({ title: (r && r.errMsg) || '继续失败', icon: 'none' });
    } catch (err) { wx.showToast({ title: (err && err.message) || '网络异常', icon: 'none' }); }
  },
  async cancelJob(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const that = this;
    wx.showModal({
      title: '取消任务', content: '取消后本次学习/导入停止，已写入的知识保留。确定取消？', confirmText: '取消任务',
      success: async function (res) {
        if (!res.confirm) return;
        try {
          const r = await ai.kbImportCancel(id);
          if (r && r.success) {
            wx.showToast({ title: '已取消', icon: 'none' });
            that.clearImportJob(id);
            const arr = (that.data.importJobs || []).filter(function (x) { return x && x.taskId !== id; });
            that.setData({ importJobs: arr });
          } else wx.showToast({ title: (r && r.errMsg) || '取消失败', icon: 'none' });
        } catch (err) { wx.showToast({ title: (err && err.message) || '网络异常', icon: 'none' }); }
      }
    });
  },

  async doRemove(e) {
    const id = e.currentTarget.dataset.id;
    const that = this;
    wx.showModal({
      title: '删除条目', content: '删除后 AI 不再引用这条知识，确定删除？', confirmText: '删除',
      success: async function (res) {
        if (!res.confirm) return;
        try {
          const r = await ai.kbRemove(id);
          if (r && r.success) { wx.showToast({ title: '已删除', icon: 'success' }); await that.load(); }
          else wx.showModal({ title: '删除失败', content: (r && r.errMsg) || '请重试', showCancel: false });
        } catch (err) { wx.showToast({ title: (err && err.message) || '网络异常', icon: 'none' }); }
      }
    });
  }
}));
