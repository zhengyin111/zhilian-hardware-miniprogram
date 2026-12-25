// pages/settings/components/kb-panel/kb-panel.js —— v1.6.30：知识库面板（组件版，内嵌在「通用设置 → AI 设置」）
// 由 pages/admin/kb/kb.js 的同名逻辑移植：能力与页面版完全一致（多选可见范围 / 后台导入任务进度 / 批量删除 / 模板导出）
// 差异：用 Component + lifetimes；无返回头；顶部「全局知识库 / 公司知识库」分段可切。
const ai = require('../../../../services/ai');
const { isPlatformManager, isCompanyAdmin } = require('../../../../utils/auth');
// v1.6.99：模板导出改用主包内 xlsx-lite（不再依赖管理端 SheetJS 分包）

const IMPORT_JOBS_KEY = 'ai.kbImportJobs';
// v1.6.30：多个组件实例时 _importWatching 挂在 instance 上没问题（组件实例独立 this）；无需 WeakSet

// 任务进度百分比（已处理 = written + skipped + failed；总量 > 0 才算；完成恒 100）
// AI 学习（model）用 done/total（已学习单元 / 单元总数）
function jobPct(pg) {
  const total = Number(pg && pg.total) || 0;
  if (pg && pg.state === 'done') return 100;
  if (pg && pg.model) {
    const dn = Number(pg && pg.done) || 0;
    if (total > 0) return Math.min(99, Math.round(dn * 100 / total));
    return 0;
  }
  const done = (Number(pg && pg.written) || 0) + (Number(pg && pg.skipped) || 0) + (Number(pg && pg.failed) || 0);
  if (total > 0) return Math.min(99, Math.round(done * 100 / total));
  return 0;
}
function upsertJob(list, job) {
  const arr = (list || []).slice();
  const i = arr.findIndex(function (x) { return x && x.taskId === job.taskId; });
  if (i >= 0) { arr[i] = Object.assign({}, arr[i], job); return arr; }
  arr.push(job);
  return arr;
}

Component({
  // 需要吃 app.wxss 的全局变量/类（玻璃底、主题色令牌）
  options: { styleIsolation: 'apply-shared', addGlobalClass: true },
  properties: {
    embedded: { type: Boolean, value: true }
  },
  data: {

    // v1.6.30：embedded（内嵌在 AI 设置里）/ canGlobal / canCompany
    scope: 'global',
    embedded: false,
    canGlobal: false,
    canCompany: false,
    companyName: '',
    items: [],
    filtered: [],
    kw: '',
    // v1.6.81：分页（服务端只取一页 → 不再一次拉全库撞 3 秒超时）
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
    syncing: false,   // v1.6.102：小程序知识库正在同步商品库
    canUpload: true,
    // v1.6.25：后台导入任务列表（可同时多个，互不覆盖）—— 每项 {taskId,name,mode,state,total,written,skipped,failed,pct}
    importJobs: [],
    kbUploadList: [],   // v1.6.126：文件上传记录
    // v1.6.79：已暂停的任务（不再参与轮询）—— 单独一块显示，每项带「▶ 继续学习」按钮
    pausedJobs: [],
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
    selectedCount: 0
  },

  methods: {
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
    async doBatchDelete() {
      const ids = (this.data.selectedIds || []).slice();
      if (!ids.length) { wx.showToast({ title: '请先勾选要删除的条目', icon: 'none' }); return; }
      const r = await new Promise(function (resolve) {
        wx.showModal({ title: '批量删除', content: '删除所选 ' + ids.length + ' 条知识？删除后 AI 不再引用，不可恢复。', confirmText: '删除', success: function (res) { resolve(res.confirm); }, fail: function () { resolve(false); } });
      });
      if (!r) return;
      wx.showLoading({ title: '删除中…', mask: true });
      let okN = 0, failN = 0;
      for (let i = 0; i < ids.length; i++) {
        try { const rr = await ai.kbRemove(ids[i]); if (rr && rr.success) okN++; else failN++; }
        catch (e) { failN++; }
      }
      wx.hideLoading();
      wx.showToast({ title: '已删除 ' + okN + ' 条' + (failN ? '，失败 ' + failN + ' 条' : ''), icon: 'none' });
      this.setData({ selectMode: false, selectedIds: [], selectedCount: 0 });
      await this.load();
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

    // v1.6.30：组件版初始化（原页面 onLoad）。内嵌在 AI 设置里：超管可切「全局 / 公司」两段，公司管理员只有公司段。
    //   注意：组件在「AI 设置」折叠卡里是 wx:if 懒挂载的（展开才创建），所以 attached 时数据一定是新鲜的。
    //   若超级管理员同时也管公司（isCompanyAdmin），默认停在「全局知识库」，可点分段切到公司库。
    init() {
      const canGlobal = isPlatformManager();
      const canCompany = isCompanyAdmin();
      const scope = canGlobal ? 'global' : (canCompany ? 'company' : 'global');
      this.setData({ scope: scope, embedded: true, canGlobal: canGlobal, canCompany: canCompany });
      this.load();
      this.restoreImportJobs();
    },
    goBack() { wx.navigateBack({ delta: 1 }); },
    // v1.6.30：内嵌时切换「全局 / 公司」知识库
    switchScope(e) {
      const sc = e.currentTarget.dataset.s;
      if (sc === this.data.scope) return;
      if ((sc === 'global' || sc === 'kbbase') && !this.data.canGlobal) return;
      if (sc === 'company' && !this.data.canCompany) return;
      this.setData({ scope: sc, kw: '', filtered: [], items: [], kbTotal: 0, kbHasMore: false, kbSkip: 0 });
      this.load({ silent: true });
      this.restoreImportJobs();
    },
    // v1.6.20：页面重新显示时补拉一次后台导入进度（离开期间轮询停了）
    onShow() {
      this.resumeImportJobs();
      // v1.6.126：同步刷新文件上传记录
      try { this.loadKbUploadList(); } catch (e) {}
    },


    // v1.6.25：从本机恢复导入任务 —— 全部任务都展示（列表），再拉最新进度并继续轮询
    restoreImportJobs() {
      const jobs = this.loadImportJobs();
      if (!jobs.length) return;
      // v1.6.79：本机记着「已暂停」的任务不参与自动轮询，直接挂到 pausedJobs（点 ▶ 继续学习 才恢复）
      const paused = [];
      const active = [];
      jobs.forEach(function (j) {
        if (j && j.state === 'paused') paused.push({ taskId: j.taskId, name: j.name || '文件', mode: j.mode || 'parse', state: 'paused', total: j.total || 0, written: j.written || 0, skipped: j.skipped || 0, failed: j.failed || 0, done: j.done || 0, pct: j.pct || 0, memo: (j.total > 0) ? ('已学 ' + (j.done || 0) + '/' + (j.total || 0) + ' 单元 · 写入 ' + (j.written || 0) + ' 条（点继续接着学）') : '已暂停' });
        else active.push(j);
      });
      if (paused.length) this.setData({ pausedJobs: paused });
      if (!active.length) return;
      if (this._importWatching) return;      // 防重入（onLoad + onShow 同时触发）
      // 先展示所有任务（按提交顺序）
      const view = active.map(function (j) {
        return { taskId: j.taskId, name: j.name || '文件', mode: j.mode || 'parse', state: 'queued', total: 0, written: 0, skipped: 0, failed: 0, pct: 0 };
      });
      this.setData({ importJobs: view });
      this.watchImport(active);
    },

    // v1.6.20：后台解析可能一小会儿没进展（离开页面轮询停了）→ onShow 时补拉一次并继续轮询
    resumeImportJobs() {
      if (this._importWatching) return;      // 已在轮询，不重复起
      const jobs = this.loadImportJobs();
      if (!jobs.length) return;
      this.restoreImportJobs();
    },

    noop() {},

    // v1.6.81：服务端分页加载 —— 一次只拉一页（默认 60 条），滚到底再 loadMore；
    //   原来一次性 fetchKbAll 翻完所有分页（3000 条 = 30 页串行），经常 >3s → 客户端硬超时「响应超时（客户端 3 秒上限）」。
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
          this.setData({
            items: merged, companyName: r.companyName || '',
            filtered: this._filter(merged, this.data.kw),
            allowCompanyUpload: allow,
            canUpload: (this.data.scope !== 'company' && this.data.scope !== 'kbbase') || (this.data.scope === 'kbbase' ? true : (!!(r.canEdit) && allow)),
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
    // 滚到底加载下一页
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
      // v1.6.81：关键词交给服务端查（本地只有第一页 60 条，本地过滤会「明明有却搜不到」）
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

    // v1.6.102：小程序知识库 —— 同步「小程序商品库」的型号/参数（增量：新品新增、改参数更新、没变跳过）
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

    // v1.6.126：文件上传记录 —— 列出本人最近的导入任务，标出学完/未学完/失败
    async loadKbUploadList() {
      try {
        const r = await ai.kbImportList(this.data.scope || '', { limit: 30 });
        if (r && r.success) this.setData({ kbUploadList: r.items || [] });
      } catch (e) {}
    },
    // v1.6.126：对没学完的任务「补学」
    async resumeUpload(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      try {
        const r = await ai.kbImportResume(id, { fill: true });
        if (r && r.success) {
          wx.showToast({ title: '已开始补学（已写入的不会重复）', icon: 'none', duration: 2200 });
          await this.loadKbUploadList();
        } else wx.showToast({ title: (r && r.errMsg) || '补学失败', icon: 'none' });
      } catch (err) { wx.showToast({ title: (err && err.message) || '网络异常', icon: 'none' }); }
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
    // v1.6.99：改走主包内 xlsx-lite（不再依赖 admin 分包 SheetJS；分包没加载时旧版直接提示「表格库未加载」）
    exportTemplate() {
      let XL = null;
      try { XL = require('../../../../utils/xlsx-lite.js'); } catch (e) { XL = null; }
      if (!XL) { wx.showToast({ title: '导出引擎不可用，请升级后重试', icon: 'none' }); return; }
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
        const rows = [header.map(function (h) { return { v: h, s: 'head' }; })].concat(samples.map(function (r) { return r.map(function (c) { return { v: c }; }); }));
        const b64 = XL.build({
          sheetName: '知识库模板',
          cols: [{ wch: 36 }, { wch: 60 }, { wch: 16 }, { wch: 28 }],
          rows: rows
        });
        const fp = wx.env.USER_DATA_PATH + '/AI知识库导入模板.xlsx';
        const that = this;
        wx.getFileSystemManager().writeFile({
          filePath: fp, data: b64, encoding: 'base64',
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
          // v1.6.69：云端对「同 scope 同文件名」做了复用防护（正在学 / 已学完都不再新建任务）——
          //   reused/在跑：把已有任务挂进列表继续看进度；alreadyLearned：直接提示「这份文件已经学过」。
          let alreadyLearnedN = 0;
          let reusedRunningN = 0;
          let resumedN = 0;
          for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const name = f.name || '文件';
            const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || 'bin';
            try {
              const up = await wx.cloud.uploadFile({ cloudPath: 'ai/kb/' + Date.now() + '-' + i + '.' + ext, filePath: f.path });
              // v1.6.102：带内容指纹（文件大小+修改时间+文件名）→ 同一份内容再传自动续跑，不再从头学
              const hash = (name || '') + '|' + ((f.size != null) ? f.size : '') + '|' + ((f.time != null) ? f.time : '');
              const r = mode === 'ai'
                ? await ai.kbImportStart(up.fileID, name, that.data.scope, mode)
                : await ai.kbImportStart(up.fileID, name, that.data.scope, mode, { unitsHash: hash });
              if (r && r.success && r.taskId) {
                if (r.alreadyLearned) { alreadyLearnedN++; continue; }
                if (r.reused) reusedRunningN++;
                // v1.6.79：同一份文件之前学了一半被中断/失败 → 云端复用原任务从断点续跑（resumed=true）
                if (r.resumed) resumedN++;
                started.push({ taskId: r.taskId, name: name, mode: mode });
              } else failed.push(name + ((r && r.errMsg) ? ('（' + r.errMsg + '）') : '（提交失败）'));
            } catch (e) { failed.push(name + '（上传失败）'); }
          }
          wx.hideLoading();
          if (failed.length) wx.showModal({ title: '部分文件未提交', content: failed.slice(0, 5).join('\n'), showCancel: false });
          if (alreadyLearnedN > 0 && !started.length) {
            wx.showToast({ title: '这份文件已经学过了，不重复学习', icon: 'none', duration: 2200 });
            return;
          }
          if (!started.length) return;
          if (resumedN > 0) wx.showToast({ title: resumedN + ' 个文件从中断处继续学习', icon: 'none', duration: 2200 });
          else if (alreadyLearnedN > 0) wx.showToast({ title: alreadyLearnedN + ' 个文件已学过、不重复学习', icon: 'none', duration: 2200 });
          else if (reusedRunningN > 0) wx.showToast({ title: '这份文件正在学习，继续查看进度', icon: 'none', duration: 2000 });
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
      // v1.6.78：generation 守卫 —— 组件销毁 / 重新 watch 后，旧 tick 链必须自动退出
      //   （此前 detached 只把 _importWatching 置 false，已排上的 setTimeout(tick) 会继续跑 → 无限轮询 kbImportPoll → 反复撞客户端 3 秒超时）
      const gen = (this._watchGen = (this._watchGen || 0) + 1);
      const dead = function () { return that._watchGen !== gen || that._detached; };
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
          if (dead()) return;   // v1.6.78：组件已销毁/轮询已换代 → 停止
          try {
            const r = await ai.kbImportPoll(job.taskId);
            if (dead()) return; // 请求回来时可能已卸载
            if (r && r.status === 'done') {
              const res = r.result || {};
              finishOne(job);
              // v1.6.125：写入 + 跳过 + 失败 < 总数 → 提示漏写；重传同名会自动补学
              const totN2 = Number(res.total) || 0;
              const covN2 = (Number(res.written) || 0) + (Number(res.skipped) || 0) + (Number(res.failed) || 0);
              const missN2 = totN2 > 0 ? Math.max(0, totN2 - covN2) : 0;
              if (missN2 > 0) wx.showModal({ title: '有 ' + missN2 + ' 条没写入', content: job.name + '：共 ' + totN2 + ' 条，写入 ' + (res.written || 0) + ' 条，跳过 ' + (res.skipped || 0) + ' 条，失败 ' + (res.failed || 0) + ' 条。\n重新上传同一份文件会自动补学缺失的条目（已写入的不会重复）。', showCancel: false });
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
              // v1.6.78：★ paused 不再自动轮询！此前每 2.5s 无限 poll（任务一直暂停 → 永远轮询），
              //   用户「已没有在运行的学习任务」却仍时不时撞 3 秒超时就是它。
              //   保留在列表显示「已暂停」；用户点「继续」时 resumeJob 会重新 watchImport 恢复轮询。
              // v1.6.78：★ paused 不再自动轮询！此前每 2.5s 无限 poll（任务一直暂停 → 永远轮询），
              //   用户「已没有在运行的学习任务」却仍时不时撞 3 秒超时就是它。
              //   保留在列表显示「已暂停」；用户点「继续」时 resumeJob 会重新 watchImport 恢复轮询。
              // v1.6.79：暂停的任务移到「已暂停」区（pausedJobs），不再留在「正在处理 N 个」里
              const pgP = (r && r.progress) || {};
              const pj = { taskId: job.taskId, name: job.name, mode: job.mode || 'parse', state: 'paused', total: pgP.total || 0, written: pgP.written || 0, skipped: pgP.skipped || 0, failed: pgP.failed || 0, done: pgP.done || 0, pct: jobPct(pgP), memo: pgP.model ? ('已学 ' + (pgP.done || 0) + '/' + (pgP.total || 0) + ' 单元 · 写入 ' + (pgP.written || 0) + ' 条（点继续接着学）') : ('已写入 ' + (pgP.written || 0) + '/' + (pgP.total || 0) + ' 条（点继续接着做）') };
              const pArr = (that.data.pausedJobs || []).filter(function (x) { return x.taskId !== job.taskId; });
              pArr.push(pj);
              that.setData({ pausedJobs: pArr });
              finishOne(job);
              return;
            }
            const pg = (r && r.progress) || {};
            // 更新这一条任务自己的进度（百分比 + 计数）
            // v1.6.29：AI 学习按 done/total（单元）算百分比；同时带上 lastError 供文案提示
            // v1.6.31：pending（云端排队中）/ lastBeat（最近心跳）
            // v1.6.44：★ 诊断 —— 全程 0 且没红字多半是「卡住了却没人报错」：连续 25 次轮询（≈30s）心跳没变化
            //   → 在任务卡上写一句可读的卡住提示（红字），并给出下一步该做什么
            job._pollN = (job._pollN || 0) + 1;
            job._to = 0;   // v1.6.78：成功一次就清零（连续超时计数）
            const hb = (r && (r.lastBeat || r.initedAt || r.createdAt)) || 0;
            if (hb && hb !== job._lastBeat) { job._lastBeat = hb; job._lastBeatAt = Date.now(); }
            let stalledTip = '';
            if (!job._lastBeatAt) job._lastBeatAt = Date.now();
            const stalledSec = Math.round((Date.now() - job._lastBeatAt) / 1000);
            const started = !!(r && (r.initedAt || r.runner));
            if (job._pollN > 25 && !started) {
              stalledTip = '云端还没开始处理（建任务后 ' + Math.round((Date.now() - (r.createdAt || Date.now())) / 1000) + 's 无进展）。可能是云函数没有部署到最新版本，或云函数调用失败；请取消后重试';
            } else if (job._pollN > 25 && stalledSec > 30) {
              stalledTip = '已 ' + stalledSec + 's 没有新的进展（可能模型接口卡住或云函数被回收）。可取消后重新上传，或点暂停再继续';
            }
            // v1.6.65：失败计数（r.failCount / r.lastFailErr）—— 模型调用失败但任务还在重试时，
            //   把「第 N 次失败：原因」显示在任务卡上（原来只在 progress.lastError，且接力每跳会被清空 → 看不到原因）。
            let failTip = '';
            const fc = Number((r && r.failCount) || 0);
            if (fc >= 1 && !(pg.written > 0)) {
              failTip = '模型调用失败（第 ' + fc + ' 次重试中）' + ((r && r.lastFailErr) ? '：' + String(r.lastFailErr).slice(0, 80) : '');
            }
            // v1.6.66：接力诊断 —— 最近一跳（reason/ms/grew/warn）直接拼进 diag，0% 时能看出「在跑」还是「模型没进展」。
            //   relayLast 来自 kbImportPoll：{ reason:'ran'|'busy'|'exception'|'denied', ms, grew, warn, written, idx, total }
            const rl = (r && r.relayLast) || null;
            let relayTxt = '';
            if (rl && rl.reason === 'ran') {
              relayTxt = (rl.grew ? '上一跳推进了' : '上一跳无进展') + '（' + (Math.round((rl.ms || 0) / 100) / 10) + 's）';
              if (!rl.grew && rl.warn) relayTxt += '：' + String(rl.warn).slice(0, 40);
            } else if (rl && rl.reason === 'exception') {
              relayTxt = '上一跳异常：' + String(rl.err || '').slice(0, 50);
            } else if (rl && rl.reason === 'denied') {
              relayTxt = '上一跳被拒：' + String(rl.err || '').slice(0, 50);
            } else if (rl && rl.reason === 'busy') {
              relayTxt = '上一跳在忙（等租约）';
            } else if (r && r.relayAlive === false) {
              relayTxt = '暂无接力在跑';
            }
            const diagTxt = '云端' + (r.initedAt ? '已开工' : '未开工') + ' · 心跳 ' + (hb ? (Math.max(0, Math.round((Date.now() - hb) / 1000)) + 's前') : '-')
              + ' · ' + ((r && r.relayAlive) ? '接力中' : '空闲') + (relayTxt ? (' · ' + relayTxt) : '');
            // v1.6.82：旧版 1600 上限学过的任务（truncated1600）—— 云端会自动重解析补全，这里给出提示让用户知道还在继续
            if (r && r.truncated1600) {
              if (!stalledTip) stalledTip = '旧版 1600 上限截断，正在自动补全剩余（不用重传）';
            }
            updateOne(job.taskId, {
              state: pg.state || 'queued', total: pg.total || 0, written: pg.written || 0,
              skipped: pg.skipped || 0, failed: pg.failed || 0, pct: jobPct(pg),
              done: pg.done || 0, model: pg.model ? 1 : 0, lastError: pg.lastError || failTip || stalledTip, processing: !!(r && r.processing),
              pending: !!(r && r.pending), lastBeat: hb, pollN: job._pollN, initedAt: (r && r.initedAt) || 0,
              diag: diagTxt
            });
            // running 时继续轮询（v1.6.29：kbImportPoll 已改为纯读；续跑由云端接力负责）
            if (!dead()) setTimeout(tick, 2400);
          } catch (e) {
            // v1.6.31：任务已被取消（列表里已移除）→ 停止轮询
            if (dead()) return;
            // v1.6.78：轮询连续超时（客户端 3 秒掐断）不再无限重试 ——
            //   每次超时退避（2.5s 起翻倍，封顶 10s），连续 6 次仍失败就放弃这一条并移除本机任务记录，
            //   避免任务已「中断」（云端无接力）时前端仍每 2.5s 撞一次超时、把「响应超时」反复刷出来。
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
          wx.showToast({ title: '已继续', icon: 'none' });
          // v1.6.79：点「▶ 继续学习」→ 从 pausedJobs 移回正在处理，并重新挂进轮询（云端从 nextIndex 断点续学）
          const p = (this.data.pausedJobs || []).find(function (x) { return x && x.taskId === id; });
          const rest = (this.data.pausedJobs || []).filter(function (x) { return x && x.taskId !== id; });
          this.setData({ pausedJobs: rest });
          if (p) {
            const resumedJob = { taskId: p.taskId, name: p.name, mode: p.mode || 'parse' };
            const jobs = this.loadImportJobs();
            if (!jobs.some(function (x) { return x && x.taskId === id; })) { jobs.push(resumedJob); this.saveImportJobs(jobs); }
            const cur = upsertJob(this.data.importJobs || [], { taskId: p.taskId, name: p.name, mode: p.mode || 'parse', state: 'queued', total: p.total || 0, written: p.written || 0, skipped: p.skipped || 0, failed: p.failed || 0, done: p.done || 0, pct: p.pct || 0 });
            this.setData({ importJobs: cur });
            this._importWatching = false;
            this.watchImport([resumedJob]);
          }
          this._setJobState(id, 'writing');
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
  },
  lifetimes: {
    attached() { this._detached = false; this.init(); },
    detached() { this._importWatching = false; this._detached = true; this._watchGen = (this._watchGen || 0) + 1; }
  },
  pageLifetimes: {
    show() { this.onShow(); }
  }
});
