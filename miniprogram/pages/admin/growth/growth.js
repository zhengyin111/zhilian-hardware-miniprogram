// pages/admin/growth/growth.js —— AI 成长中心（v1.8.48 / v1.8.49）
// 沉淀审阅 / 冲突复审 / 反馈归因 / 评测回归 / 技能与工具策略 / 我的长期记忆 + 知识治理跳转
const { themed } = require('../../../utils/theme');
const ai = require('../../../services/ai');

const TABS = [
  // v1.8.155：「沉淀审阅」tab 停用（无待审业务，入口移除）
  { k: 'conflict', label: '冲突复审' },
  { k: 'feedback', label: '反馈归因' },
  { k: 'eval', label: '评测回归' },
  { k: 'skill', label: '技能工具' },
  { k: 'memory', label: '我的记忆' }
];
const GOV_LINKS = [
  { label: '📤 上传与维护', sub: 'AI 学习 / 批量导入', url: '/pages/admin/kb/kb?scope=all&tab=upload' },
  { label: '📋 知识库条目', sub: '查看 / 编辑 / 清理', url: '/pages/admin/kb/kb?scope=all&tab=list' },
  { label: '🧠 配单规则库', sub: '规则 / 启停 / 批量上传', url: '/pages/admin/rules/rules' },
  { label: '🔗 产品关联', sub: '必配关系', url: '/pages/admin/relations/relations' },
  { label: '🧩 技能库', sub: '技能与默认设置', url: '/pages/admin/skills/skills' },
  { label: '📊 AI 模型表现', sub: '成功率 / 耗时 / 赞踩', url: '/pages/admin/model-stats/model-stats' }
];
const STATUS_LABEL = { pending: '待归因', converted: '已转待审', ignored: '已忽略', resolved: '已处理', logged: '已记录' };
function fmtTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n);
  return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function splitList(s) {
  return String(s || '').split(/[,，、\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
}
// v1.8.51：搜索框 —— 对当前 tab 的条目做即时本地过滤（不增加云端读次数）
const KW_MAP = {
  reviewCards: 'reviewCardsV', reviewHistory: 'reviewHistoryV', fbCases: 'fbCasesV',
  evalCases: 'evalCasesV', conflicts: 'conflictsV', stale: 'staleV', conflictRecent: 'conflictRecentV',
  toolList: 'toolListV', skillBy: 'skillByV', skillCandidates: 'skillCandidatesV', myMems: 'myMemsV'
};
function hitKw(item, kw) {
  if (!kw) return true;
  const parts = [];
  Object.keys(item || {}).forEach(function (k) {
    const v = item[k];
    if (v == null) return;
    if (typeof v === 'string') parts.push(v);
    else if (typeof v === 'number' || typeof v === 'boolean') parts.push(String(v));
    else parts.push(JSON.stringify(v));
  });
  return parts.join(' ').toLowerCase().indexOf(kw) >= 0;
}

Page(themed({
  data: {
    tabs: TABS, govLinks: GOV_LINKS, tab: 'conflict', tabLabel: '冲突复审', canReview: false, loading: true,
    kw: '',
    reviewScope: 'global', reviewMode: 'pending', reviewCards: [], reviewHistory: [],
    reviewCount: 0, reviewLoading: false, reviewActing: false,
    globalPendingCount: 0, companyPendingCount: 0,
    fbStat: { up: 0, down: 0, pending: 0 }, fbCases: [],
    evalCases: [], evalStats: { passRate: 0, topFails: [] }, newCase: { question: '', mustModels: '', mustKeywords: '' },
    conflicts: [], stale: [], toolList: [], skillBy: [], skillCandidates: [],
    // v1.8.62：复审记录（已保留/已停用/已复审）—— 卡片上打标签，处理过的条目列表可见
    conflictRecent: [], conflictRecentV: [],
    // v1.8.61：冲突复审 · 修改弹层状态
    ceOpen: false, ceKind: 'rule', ceId: '', ceTitle: '', ceContent: '', ceSaving: false,
    myMems: [], myMemPending: 0,
    reviewCardsV: [], reviewHistoryV: [], fbCasesV: [], evalCasesV: [], conflictsV: [], staleV: [],
    toolListV: [], skillByV: [], skillCandidatesV: [], myMemsV: []
  },

  onLoad(options) {
    this._initTab = (options && options.tab) || '';
    this.load();
  },
  onShow() { if (!this.data.loading) this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const r = await ai.feedbackCases();
      const canReview = !!(r && r.canReview);
      let tab = this._initTab || (canReview ? 'conflict' : 'memory');
      this._initTab = '';
      if (!canReview || !TABS.some(function (t) { return t.k === tab; })) tab = 'memory';
      wx.setNavigationBarTitle({ title: canReview ? 'AI 成长中心' : '我的 AI 长期记忆' });
      this.setData({ canReview: canReview, tab: tab, tabLabel: (TABS.find(function (t) { return t.k === tab; }) || TABS[TABS.length - 1]).label });
      await this.loadTab(tab);
    } catch (e) {
      wx.showToast({ title: '加载失败', icon: 'none' });
    } finally { this.setData({ loading: false }); }
  },

  async loadTab(tab) {
    if (tab === 'review') await this.loadMemory();
    else if (tab === 'feedback') await this.loadFeedback();
    else if (tab === 'eval') await this.loadEval();
    else if (tab === 'conflict') await this.loadConflict();
    else if (tab === 'skill') await this.loadSkillTool();
    else await this.loadMemory();
  },

  switchTab(e) {
    const k = e.currentTarget.dataset.k;
    const t = TABS.find(function (x) { return x.k === k; }) || TABS[0];
    this.setData({ tab: k, tabLabel: t.label, loading: true });
    this.loadTab(k).then(() => this.setData({ loading: false })).catch(() => this.setData({ loading: false }));
  },
  // v1.8.51：合并原始列表 patch + 按当前关键词计算过滤视图，一次 setData
  applyKw(extra) {
    const d = Object.assign({}, this.data, extra || {});
    const kw = String(d.kw || '').trim().toLowerCase();
    const patch = Object.assign({}, extra || {});
    Object.keys(KW_MAP).forEach(function (src) {
      const arr = Array.isArray(d[src]) ? d[src] : [];
      patch[KW_MAP[src]] = kw ? arr.filter(function (x) { return hitKw(x, kw); }) : arr;
    });
    this.setData(patch);
  },
  onKw(e) { this.applyKw({ kw: String((e && e.detail && e.detail.value) || '') }); },
  clearKw() { this.applyKw({ kw: '' }); },
  goBack() { wx.navigateBack({ fail: function () { wx.switchTab({ url: '/pages/mine/mine' }); } }); },
  goManage(e) {
    const url = e.currentTarget.dataset.url || '';
    if (!url) return;
    wx.navigateTo({ url: url, fail: function () { wx.showToast({ title: '打不开页面，请升级到最新版本', icon: 'none' }); } });
  },

  // ── v1.8.49：知识沉淀审阅（由知识库页弹层提升为成长中心一级 tab） ──
  async loadReview() {
    const sc = this.data.reviewScope;
    this.setData({ reviewLoading: true });
    try {
      const cnt = await ai.kbPendingCount();
      if (cnt && cnt.success) {
        this.setData({ globalPendingCount: Number(cnt.globalCount) || 0, companyPendingCount: Number(cnt.companyCount) || 0 });
      }
      const [pend, hist] = await Promise.all([
        ai.kbPendingList({ scope: sc, mode: 'pending', skip: 0, limit: 50 }),
        ai.kbPendingList({ scope: sc, mode: 'history', skip: 0, limit: 30 })
      ]);
      if (this.data.reviewScope !== sc) return;
      this.applyKw({
        reviewCards: (pend && pend.success) ? (pend.items || []) : [],
        reviewCount: (pend && pend.pendingCount) || 0,
        reviewHistory: (hist && hist.success) ? (hist.items || []) : []
      });
    } catch (e) {} finally { this.setData({ reviewLoading: false }); }
  },
  switchReviewScope(e) {
    const sc = e.currentTarget.dataset.s === 'company' ? 'company' : 'global';
    if (sc === this.data.reviewScope) return;
    this.applyKw({ reviewScope: sc, reviewCards: [], reviewHistory: [], reviewCount: 0 });
    this.loadReview();
  },
  async decidePending(e) {
    const d = e.currentTarget.dataset;
    const id = String(d.id || '');
    const approve = d.approve === '1';
    if (!id || this.data.reviewActing) return;
    this.setData({ reviewActing: true });
    try {
      const r = await ai.confirmLearn(id, approve);
      wx.showToast({ title: r && r.success ? (approve ? '已采用写入知识库' : '已丢弃（记录已留存）') : ((r && r.errMsg) || '处理失败'), icon: 'none' });
      if (r && r.success) this.loadReview();
    } catch (err) { wx.showToast({ title: '操作失败，请检查网络', icon: 'none' }); }
    finally { this.setData({ reviewActing: false }); }
  },

  async loadFeedback() {
    try {
      const r = await ai.feedbackCases();
      const items = (r.items || []).map(function (c) {
        return Object.assign({}, c, { statusLabel: STATUS_LABEL[c.status] || c.status, timeText: fmtTime(c.createdAt) });
      });
      this.applyKw({ fbCases: items, fbStat: { up: r.up || 0, down: r.down || 0, pending: r.pending || 0 } });
    } catch (e) {}
  },
  async adoptAttribution(e) {
    const id = e.currentTarget.dataset.id, idx = Number(e.currentTarget.dataset.idx) || 0;
    const r = await ai.feedbackCaseDecide(id, 'toPending', idx);
    wx.showToast({ title: r && r.success ? '已转待审沉淀' : '操作失败', icon: 'none' });
    if (r && r.success) this.loadFeedback();
  },
  async decideCase(e) {
    const id = e.currentTarget.dataset.id, decision = e.currentTarget.dataset.decision;
    const r = await ai.feedbackCaseDecide(id, decision);
    wx.showToast({ title: r && r.success ? '已处理' : '操作失败', icon: 'none' });
    if (r && r.success) this.loadFeedback();
  },

  async loadEval() {
    try {
      const [cs, st] = await Promise.all([ai.evalCaseList(), ai.evalStats()]);
      this.applyKw({ evalCases: cs.items || [], evalStats: { passRate: (st.runs && st.runs[0] && st.runs[0].passRate) || 0, topFails: st.topFails || [], runs: st.runs || [] } });
    } catch (e) {}
  },
  onCaseInput(e) {
    const f = e.currentTarget.dataset.f;
    this.setData({ ['newCase.' + f]: e.detail.value });
  },
  async addEvalCase() {
    const c = this.data.newCase || {};
    if (!String(c.question || '').trim()) { wx.showToast({ title: '请填写测试问题', icon: 'none' }); return; }
    const expected = { expectQuote: true, mustModels: splitList(c.mustModels), mustKeywords: splitList(c.mustKeywords), noInternalError: true };
    const r = await ai.evalCaseAdd({ question: c.question.trim(), expected: expected, title: c.question.trim().slice(0, 30) });
    if (r && r.success) { this.setData({ newCase: { question: '', mustModels: '', mustKeywords: '' } }); this.loadEval(); wx.showToast({ title: '用例已保存', icon: 'none' }); }
    else wx.showToast({ title: (r && r.errMsg) || '保存失败', icon: 'none' });
  },
  async removeEvalCase(e) {
    const id = e.currentTarget.dataset.id;
    const r = await ai.evalCaseRemove(id);
    if (r && r.success) this.loadEval();
  },
  async runOfflineEval() {
    wx.showLoading({ title: '正在离线回归…' });
    try {
      const r = await ai.evalRun({ mode: 'offline' });
      wx.hideLoading();
      if (r && r.success) {
        wx.showToast({ title: '通过率 ' + r.passRate + '%', icon: 'none' });
        this.loadEval();
      } else wx.showToast({ title: (r && r.errMsg) || '评测失败', icon: 'none' });
    } catch (e) { wx.hideLoading(); }
  },

  async loadConflict() {
    try {
      const r = await ai.conflictReview({});
      const recent = (r.recent || []).map(function (x) {
        return Object.assign({}, x, {
          key: String(x.kind || '') + '__' + String(x.id || '') + '__' + String(x.op || ''),
          timeText: fmtTime(x.at)
        });
      });
      this.applyKw({ conflicts: r.conflicts || [], stale: r.stale || [], conflictRecent: recent });
    } catch (e) {}
  },
  async resolveConflict(e) {
    const d = e.currentTarget.dataset;
    // v1.8.56：op = disable（停用该条）/ keep（保留该条，确认以它为准）/ touch（标记已复审）
    const r = await ai.conflictResolve({ kind: d.kind, id: d.id, ids: [d.id], op: d.op });
    if (r && r.success) {
      // v1.8.61：明确告诉用户「哪条生效了」—— 原来只 toast「已停用」，分不清作用在哪条
      const t = (r.touched && r.touched[0] && r.touched[0].title) || d.title || '';
      const act = d.op === 'keep' ? '已保留' : (d.op === 'disable' ? '已停用' : '已处理');
      wx.showToast({ title: (t ? (act + '：' + t) : act).slice(0, 24), icon: 'none', duration: 2200 });
      await this.loadConflict();
    } else {
      wx.showToast({ title: (r && r.errMsg) || '失败', icon: 'none' });
    }
  },

  // ── v1.8.61：冲突复审 · 修改（规则 / 知识库都支持）──
  //   · 打开编辑弹层预填该条标题 + 内容；保存后自动重跑冲突检测 → 不再冲突的条目自然不从列表消失
  //   · 不再冲突 = 这一条 OK 了；仍然冲突 = 会继续出现在列表里（改完还是冲突）
  openConflictEdit(e) {
    const d = e.currentTarget.dataset;
    const kind = d.kind === 'rule' ? 'rule' : 'kb';
    // 从当前数据里找条目，拿完整内容（冲突卡片里 content 只截了 120 字，不够编辑）
    let it = null;
    try {
      const all = [];
      (this.data.conflicts || []).forEach(function (c) { if (c.kind === kind) { all.push(c.a, c.b); } });
      it = all.find(function (x) { return x && x.id === d.id; }) || null;
    } catch (eI) { it = null; }
    this.setData({
      ceOpen: true, ceKind: kind, ceId: String(d.id || ''),
      ceTitle: (it && it.title) || d.title || '',
      ceContent: (it && it.content) || ''
    });
  },
  closeConflictEdit() { this.setData({ ceOpen: false }); },
  noop() {},
  onCeInput(e) {
    const f = e.currentTarget.dataset.f;
    if (f === 'title') this.setData({ ceTitle: e.detail.value });
    else this.setData({ ceContent: e.detail.value });
  },
  async saveConflictEdit() {
    if (this.data.ceSaving) return;
    const kind = this.data.ceKind;
    const title = String(this.data.ceTitle || '').trim();
    const content = String(this.data.ceContent || '').trim();
    if (!title || !content) { wx.showToast({ title: '标题和内容必填', icon: 'none' }); return; }
    this.setData({ ceSaving: true });
    wx.showLoading({ title: '保存中…' });
    try {
      // 规则走 rulesUpdate；知识库走 kbUpdate（两者 uid 分开，kind 已区分）
      // kbUpdate 只传 title/content：云端对未传字段（tags/visibleRoles）不覆盖，原标签与可见范围保持不变
      const r = (kind === 'rule')
        ? await ai.rulesUpdate({ id: this.data.ceId, title: title, content: content })
        : await ai.kbUpdate(this.data.ceId, { title: title, content: content });
      wx.hideLoading();
      if (r && r.success) {
        this.setData({ ceOpen: false });
        wx.showToast({ title: '已保存 · 正在重新检测冲突', icon: 'none', duration: 1500 });
        // 保存后自动重跑冲突检测：不冲突的条目会从列表消失
        await this.loadConflict();
        const left = (this.data.conflicts || []).filter(function (c) { return c.kind === kind && (c.a.id === this.data.ceId || c.b.id === this.data.ceId); }.bind(this));
        if (!left.length) wx.showToast({ title: '已修改 · 该条不再冲突', icon: 'none', duration: 1800 });
      } else {
        wx.showModal({ title: '保存失败', content: (r && r.errMsg) || '请重试', showCancel: false });
      }
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: (e && e.message) || '网络异常', showCancel: false });
    } finally { this.setData({ ceSaving: false }); }
  },

  async loadSkillTool() {
    try {
      const [tp, sm, sc] = await Promise.all([ai.growth('toolPolicyGet'), ai.growth('skillMetrics'), ai.growth('skillCandidates')]);
      const enabled = tp.enabled || [];
      const labels = tp.labels || {};
      // v1.8.56：工具一行显示中文名 + 白话说明（英文专业名藏在括号里），用户能看懂每个工具干嘛的
      const toolList = (tp.all || []).map(function (name) {
        const lb = labels[name] || {};
        return { name: name, label: lb.name || name, desc: lb.desc || '', enabled: enabled.indexOf(name) >= 0 };
      });
      this.applyKw({ toolList: toolList, skillBy: sm.bySkill || [], skillCandidates: sc.items || [] });
    } catch (e) {}
  },
  async toggleTool(e) {
    const name = e.currentTarget.dataset.name;
    const cur = this.data.toolList.filter(function (x) { return x.enabled; }).map(function (x) { return x.name; });
    const next = cur.indexOf(name) >= 0 ? cur.filter(function (x) { return x !== name; }) : cur.concat([name]);
    if (!next.length) { wx.showToast({ title: '至少保留一个工具', icon: 'none' }); return; }
    const r = await ai.growth('toolPolicySet', { enabled: next });
    if (r && r.success) this.loadSkillTool();
  },
  async adoptSkillCandidate(e) {
    const r = await ai.growth('skillCandidateAdopt', { id: e.currentTarget.dataset.id });
    wx.showToast({ title: r && r.success ? '已加入技能库' : '失败', icon: 'none' });
    if (r && r.success) this.loadSkillTool();
  },

  async loadMemory() {
    try {
      const r = await ai.memLongList({ mine: true });
      const items = (r.items || []).map(function (m) {
        return Object.assign({}, m, { timeText: fmtTime(m.updatedAt) });
      });
      this.applyKw({ myMems: items, myMemPending: r.pendingCount || 0 });
    } catch (e) {}
  },
  async decideMemory(e) {
    const d = e.currentTarget.dataset;
    const r = await ai.memLongDecide(d.id, d.approve === '1');
    wx.showToast({ title: r && r.success ? '已保存' : '操作失败', icon: 'none' });
    if (r && r.success) this.loadMemory();
  }
}));
