// 通用设置（v1.5.114）：外观模式（日间/夜间/跟随系统）+ 主题（通用/圣诞）
// + 提交运行日志（已合并原「发给开发者」：日志 + 文字 + ≤4 张截图一次提交）。
const { themed } = require('../../utils/theme');
const theme = require('../../utils/theme');
const { callFunction } = require('../../utils/cloud');
const applog = require('../../utils/applog');
const version = require('../../utils/version');
const { waitReady, isPlatformManager, isSuper, isCompanyAdmin } = require('../../utils/auth');
const ai = require('../../services/ai');
const chatHist = require('../../utils/chatHist');

const AI_PROVIDERS = ['DeepSeek', '通义千问', '豆包', '自定义'];
const AI_PROVIDER_KEYS = ['deepseek', 'qwen', 'doubao', 'custom'];
// v1.6.33：模型名不再手填 —— 按供应商给下拉候选（默认 = 第一个；自定义供应商给常用 OpenAI 兼容名，也允许手填）
// v1.6.34：同步各厂商最新模型名（2026-12 官网核对）+ 保留旧代别名（旧调用仍可用）
const AI_PROVIDER_MODEL_OPTIONS = {
  // DeepSeek：deepseek-flash = DeepSeek-V4.1-Flash（支持图像理解）；deepseek-v4-pro；旧名 deepseek-chat/reasoner 兼容
  deepseek: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
  // v1.6.46：通义千问（百炼）按效果/新一代优先排序：qwen3.7-plus（均衡主力）→ qwen4-max（旗舰）→ qwen3.8 系列 → 旧代
  qwen: ['qwen3.7-plus', 'qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-flash', 'qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen-flash', 'qwen-long', 'qwen-vl-plus', 'qwen-vl-max'],
  // 豆包（火山方舟）：doubao-seed-2-2-turbo（最新）/ doubao-seed-evolving（持续迭代）/ 2-1 系列；旧代 doubao-pro 等保留
  doubao: ['doubao-seed-2-2-turbo-261215', 'doubao-seed-evolving', 'doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-turbo-260628', 'doubao-pro', 'doubao-pro-32k', 'doubao-lite', 'doubao-lite-32k', 'doubao-vision-pro'],
  // 自定义（OpenAI 兼容中转）：较新的 GPT / Claude / Gemini / GLM / Kimi
  custom: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-5-mini', 'gpt-5', 'claude-sonnet-4-5', 'claude-opus-4-1', 'gemini-2.5-flash', 'gemini-2.5-pro', 'glm-4.6', 'kimi-k2-turbo']
};
const AI_PROVIDER_MODELS = { deepseek: 'deepseek-flash', qwen: 'qwen3.7-plus', doubao: 'doubao-seed-2-2-turbo-261215', custom: 'gpt-4.1-mini' };
// v1.6.52：供应商默认接口地址。qwen 默认「按量付费」；若用百炼 Token Plan 订阅套餐
// （Key 以 sk-sp- 开头），必须换成 token-plan.cn-beijing.maas.aliyuncs.com，两者 Key/地址不能混用。
// 官方口径（2026-12）：Token Plan = sk-sp- + token-plan 地址；Coding Plan = coding 地址；
// 按量付费 = sk- + dashscope 地址。错配会返回 401 Incorrect API key provided。以阿里云百炼最新文档为准。
const AI_PROVIDER_BASES = {
  deepseek: 'https://api.deepseek.com/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  custom: ''
};
const QWEN_TOKENPLAN_BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
// v1.6.54：粘贴千问 Key 时按前缀自动匹配接口地址（sk-sp- → Token Plan；普通 sk- → 按量付费默认）。
// 只在当前供应商是千问、且地址为空/另一套千问默认地址时才改，避免覆盖用户自定义地址。
function autoBaseForQwenKey(providerIdx, key, curBase, curBaseDefault) {
  const isQwen = AI_PROVIDER_KEYS[providerIdx] === 'qwen';
  const v = String(key || '');
  if (!isQwen || !v) return curBase;
  const isPlan = v.indexOf('sk-sp-') === 0;
  const knownQwen = !curBase || curBase === AI_PROVIDER_BASES.qwen || curBase === QWEN_TOKENPLAN_BASE;
  if (!knownQwen) return curBase; // 用户自定义地址，尊重不覆盖
  if (isPlan) return QWEN_TOKENPLAN_BASE;
  if (v.indexOf('sk-') === 0) return curBaseDefault || AI_PROVIDER_BASES.qwen;
  return curBase;
}
// v1.6.47：每个模型「建议用途 + 每轮问答大约费用」（按典型一次问答 ≈ 输入 3k token + 输出 1k token 估算；单位：元）
//   · 只做提示，不参与任何逻辑；价格为 2026-12 各厂商官方标价粗算，实际以账单为准
const MODEL_HINTS = {
  'deepseek-flash': '推荐：AI 学习 / 日常配单（快、便宜）',
  'deepseek-v4-pro': '复杂配单 / 造价表替换（推理更强）',
  'deepseek-chat': '旧名（已弃用，兼容）',
  'deepseek-reasoner': '强推理（慢、费；不建议做表格 JSON 输出）',
  'qwen3.7-plus': '推荐：AI 学习 / 日常配单（均衡主力）',
  'qwen4-max': '复杂配单 / 造价表替换（旗舰）',
  'qwen3.8-max': '旗舰',
  'qwen3.8-flash': '快省',
  'qwen3.7-max': '旗舰（上代）',
  'qwen3.7-flash': '快省（上代）',
  'qwen-max': '旧代旗舰',
  'qwen-plus': '旧代均衡',
  'qwen-turbo': '旧代快省',
  'qwen-flash': '旧代快省',
  'qwen-long': '长文本',
  'qwen-vl-plus': '识图',
  'qwen-vl-max': '识图',
  'doubao-seed-2-2-turbo-261215': '推荐：AI 学习 / 日常配单（快）',
  'doubao-seed-evolving': '持续迭代版',
  'doubao-seed-2-1-pro-260915': '旗舰',
  'doubao-seed-2-1-lite-260915': '快省',
  'doubao-seed-2-1-turbo-260628': '快省',
  'doubao-pro': '旧代',
  'doubao-pro-32k': '旧代',
  'doubao-lite': '旧代',
  'doubao-lite-32k': '旧代',
  'doubao-vision-pro': '识图',
  'gpt-4.1-mini': '便宜',
  'gpt-4.1': '中等',
  'gpt-5-mini': '新代小',
  'gpt-5': '旗舰',
  'claude-sonnet-4-5': '写作用强',
  'claude-opus-4-1': '旗舰',
  'gemini-2.5-flash': '快省',
  'gemini-2.5-pro': '旗舰',
  'glm-4.6': '国产旗舰',
  'kimi-k2-turbo': '国产'
};
// 每轮问答大约费用（元）：输入 ≈3k token、输出 ≈1k token
const MODEL_COST = {
  'deepseek-flash': '~0.01 元',
  'deepseek-v4-pro': '~0.03 元',
  'deepseek-chat': '~0.008 元',
  'deepseek-reasoner': '~0.02 元',
  'qwen3.7-plus': '~0.01 元',
  'qwen4-max': '~0.05 元',
  'qwen3.8-max': '~0.06 元',
  'qwen3.8-flash': '~0.005 元',
  'qwen3.7-max': '~0.06 元',
  'qwen3.7-flash': '~0.005 元',
  'qwen-max': '~0.06 元',
  'qwen-plus': '~0.02 元',
  'qwen-turbo': '~0.005 元',
  'qwen-flash': '~0.005 元',
  'qwen-long': '~0.02 元',
  'qwen-vl-plus': '~0.02 元',
  'qwen-vl-max': '~0.06 元',
  'doubao-seed-2-2-turbo-261215': '~0.01 元',
  'doubao-seed-evolving': '~0.02 元',
  'doubao-seed-2-1-pro-260915': '~0.03 元',
  'doubao-seed-2-1-lite-260915': '~0.005 元',
  'doubao-seed-2-1-turbo-260628': '~0.005 元',
  'doubao-pro': '~0.01 元',
  'doubao-pro-32k': '~0.01 元',
  'doubao-lite': '~0.005 元',
  'doubao-lite-32k': '~0.005 元',
  'doubao-vision-pro': '~0.02 元',
  'gpt-4.1-mini': '~0.02 元',
  'gpt-4.1': '~0.05 元',
  'gpt-5-mini': '~0.03 元',
  'gpt-5': '~0.15 元',
  'claude-sonnet-4-5': '~0.10 元',
  'claude-opus-4-1': '~0.50 元',
  'gemini-2.5-flash': '~0.01 元',
  'gemini-2.5-pro': '~0.08 元',
  'glm-4.6': '~0.02 元',
  'kimi-k2-turbo': '~0.02 元'
};
// v1.6.43：语义检索（embedding）候选 —— DeepSeek 不提供 embedding，选通义 / 智谱；自定义 OpenAI 兼容接口
const EMB_PROVIDERS = [
  // v1.6.46：效果优先（不按免费额度）→ qwen3.7-text-embedding（检索效果比 v4 高 ~20%）放第一并默认选中
  { key: 'qwen', label: '通义千问（百炼 DashScope）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen3.7-text-embedding', 'text-embedding-v4', 'text-embedding-v3'] },
  { key: 'zhipu', label: '智谱 BigModel', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['embedding-3', 'embedding-2'] },
  { key: 'custom', label: '自定义（OpenAI 兼容 /embeddings）', baseUrl: '', models: ['text-embedding-3-small'] }
];
const AI_PROVIDER_VISION_OPTIONS = {
  // DeepSeek：deepseek-flash 原生支持图像理解
  deepseek: ['', 'deepseek-flash'],
  // 通义：qwen4-max / qwen3.7-plus / qwen3.8-flash 均支持图像与视频输入；VL 系列保留
  qwen: ['', 'qwen3.7-plus', 'qwen4-max', 'qwen3.8-flash', 'qwen-vl-max', 'qwen-vl-plus'],
  // 豆包：seed 系列均支持多模态理解
  doubao: ['', 'doubao-seed-2-2-turbo-261215', 'doubao-seed-evolving', 'doubao-seed-2-1-pro-260915', 'doubao-vision-pro'],
  custom: ['', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-5', 'gemini-2.5-flash', 'glm-4.6']
};
// v1.6.30：判断输入值是不是「已保存的掩码」（ai.maskKey 生成：前 4 + •••••••• + 后 4）
function _isMask(v) {
  return /^.{0,4}•{4,}.{0,4}$/.test(String(v || ''));
}
function aiIdxOf(provider) {
  const i = AI_PROVIDER_KEYS.indexOf(String(provider || 'deepseek'));
  return i >= 0 ? i : 0;
}
// v1.6.33：模型名候选 = 供应商预设；若已保存的模型名不在预设里，把它放到第一位（并设选中）
// v1.6.36：模型名支持「下拉 + 手动输入」—— 点输入框可以直接打字；下拉里仍然能选候选。
//   modelTyping: true 表示用户改成了自己手输的模型名（下拉里没有它时会被放进候选第一位）。
function modelPick(provider, saved) {
  const opts = (AI_PROVIDER_MODEL_OPTIONS[provider] || AI_PROVIDER_MODEL_OPTIONS.deepseek).slice();
  const cur = String(saved || '').trim();
  if (cur && opts.indexOf(cur) < 0) opts.unshift(cur);
  const idx = cur ? Math.max(0, opts.indexOf(cur)) : 0;
  return { opts: opts, idx: idx, value: cur || opts[0] || '' };
}
function visionPick(provider, saved) {
  const opts = (AI_PROVIDER_VISION_OPTIONS[provider] || AI_PROVIDER_VISION_OPTIONS.deepseek).slice();
  const cur = String(saved || '').trim();
  if (cur && opts.indexOf(cur) < 0) opts.push(cur);
  const idx = Math.max(0, opts.indexOf(cur));
  return { opts: opts, idx: idx, value: opts[idx] || '' };
}

Page(themed({
  data: {
    mode: 'system',   // light | dark | system（v1.8.21 默认跟随系统）
    theme: 'default', // default | christmas | newyear（v1.8.84 首次默认「通用」；圣诞 / 2027 新年手动选）
    modes: [
      { key: 'light', label: '日间' },
      { key: 'dark', label: '夜间' },
      { key: 'system', label: '跟随系统' }
    ],
    // v1.5.118：两组设置都默认折叠，折叠态用摘要显示当前值
    appearanceOpen: false,
    logOpen: false,
    // v1.8.39：历史配单（本地全量留存 + 按时间清理；多端只同步最近 30 条）
    histOpen: false,
    histSum: '本地已留存',
    histOpts: [],
    modeLabel: '跟随系统',
    themeLabel: '通用',
    // 提交运行日志时附带的问题说明与截图
    fbText: '',
    fbImages: [],     // 本地临时路径（提交时上传云存储换 fileID）
    fbBusy: false,
    logCount: 80,
    // v1.5.158：版本号（体验版/线上版取上传版本号，开发版回落兜底常量）
    appVersion: version.getVersionLabel(),
    // ── v1.6.30：AI 设置（模型 + 知识库，全部收进本页折叠卡）──
    aiOpen: false,
    aiSum: '模型设置',
    // v1.6.76：AI 知识库独立折叠卡（与 AI 模型设置分开）
    kbOpen: false,
    kbSum: '上传 / 学习 / 条目管理',
    kbEntryHint: '查看全部条目，可勾选、编辑、删除',
    kbTotal: 0,
    aiTab: 'my',            // my | company | admin
    providers: AI_PROVIDERS,
    useMode: 'admin',       // 当前使用（本机偏好；以服务端 effectiveMode 对账）
    useModeLabel: '平台模型', // useMode 的中文名（WXML 不能调方法，算好放 data）
    isAdmin: false,         // 超管（决定能否配置平台模型）
    fbStats: { up: 0, down: 0, total: 0 },  // v1.6.92：AI 回答反馈统计（超管可见）
    fbLoaded: false,
    isSuperAdmin: false,
    isCompanyAdminUser: false,
    // v1.8.11：知识沉淀待审角标（平台库归超管、公司库归本公司管理员）
    kbPendingTotal: 0,
    kbGlobalPending: 0,
    kbCompanyPending: 0,
    allowCompanyKb: false,  // v1.6.53：是否允许公司上传知识库（默认关闭，超管显式开启才放行）
    // 我的模型（myMasked=true 表示输入框里是掩码（已保存 Key 的前4+后4），不再走 password 星号遮盖）
    myIdx: 0, myKey: '', myModel: 'deepseek-flash', myVision: '', myHasKey: false, myMask: '', myMasked: false,
    myBaseUrl: AI_PROVIDER_BASES.deepseek,   // v1.6.52：接口地址（可改；千问 Token Plan 用专属地址）
    // v1.6.33：模型名下拉候选 + 已保存模型名（回显）
    myModelOpts: AI_PROVIDER_MODEL_OPTIONS.deepseek, myModelIdx: 0, myModelTyping: false, myVisionOpts: AI_PROVIDER_VISION_OPTIONS.deepseek, myVisionIdx: 0, mySavedModel: '',
    // 公司模型
    company: null, coIdx: 0, coKey: '', coModel: 'deepseek-flash', coVision: '', coMask: '', coMasked: false,
    coBaseUrl: AI_PROVIDER_BASES.deepseek,
    coModelOpts: AI_PROVIDER_MODEL_OPTIONS.deepseek, coModelIdx: 0, coModelTyping: false, coVisionOpts: AI_PROVIDER_VISION_OPTIONS.deepseek, coVisionIdx: 0, coSavedModel: '',
    // 平台模型
    platform: null, adIdx: 0, adKey: '', adModel: 'deepseek-flash', adVision: '', adOpen: true, adHasKey: false, adMask: '', adMasked: false,
    // v1.6.146：平台模型按身份开放（访客 / 工程商 / 经销商，可多选）
    adOpenRoleOpts: [{ key: 'visitor', name: '访客' }, { key: 'wholesaler', name: '工程商' }, { key: 'dealer', name: '经销商' }],
    adOpenRoleSel: { visitor: true, wholesaler: true, dealer: true },
    adBaseUrl: AI_PROVIDER_BASES.deepseek,
    adModelOpts: AI_PROVIDER_MODEL_OPTIONS.deepseek, adModelIdx: 0, adModelTyping: false, adVisionOpts: AI_PROVIDER_VISION_OPTIONS.deepseek, adVisionIdx: 0, adSavedModel: '',
    // v1.6.43：语义检索（embedding）配置段（仅超管可见）
    embProviders: EMB_PROVIDERS.map(function (x) { return x.label; }),
    embIdx: 0, embModelOpts: EMB_PROVIDERS[0].models, embModelIdx: 0, embModel: EMB_PROVIDERS[0].models[0],
    embBaseUrl: EMB_PROVIDERS[0].baseUrl, embKey: '', embHasKey: false, embEnabled: false, embMasked: false,
    embTest: { loading: false, ok: false, msg: '' },
    // v1.6.75：语义检索现状诊断（配置/回退/知识带向量比例）
    embDiag: { checked: false, ok: false, text: '' },
    embBackfill: { loading: false, ok: false, msg: '' },
    embFallbackFrom: '',
    // v1.6.47：模型推荐说明 + 每条问答大约价格（选模型时更新）
    myHint: '', myCost: '', coHint: '', coCost: '', adHint: '', adCost: '',
    // 测试连接（每段独立）
    test: { my: { loading: false, ok: false, msg: '' }, company: { loading: false, ok: false, msg: '' }, admin: { loading: false, ok: false, msg: '' } },
    // 余额（每段独立）
    bal: { my: { loading: false, text: '', msg: '' }, company: { loading: false, text: '', msg: '' }, admin: { loading: false, text: '', msg: '' } }
  },

  onLoad() {
    const mode = theme.getMode();
    const t = theme.getTheme();
    this.setData({ mode: mode, theme: t, modeLabel: this._modeLabel(mode), themeLabel: this._themeLabel(t), appVersion: version.getVersionLabel() });
    // v1.8.39：历史配单摘要（本机留存条数）
    try { this.refreshHistStats(); } catch (eH0) {}
  },

  _modeLabel(m) {
    return m === 'dark' ? '夜间' : (m === 'light' ? '日间' : '跟随系统');
  },
  _themeLabel(t) {
    return t === 'christmas' ? '圣诞' : (t === 'newyear' ? '2027 新年' : '通用');
  },

  // 折叠/展开：只切一个字段，两组互不联动，用户展开提交日志时外观仍保持折叠
  toggleAppearance() { this.setData({ appearanceOpen: !this.data.appearanceOpen }); },
  toggleLog() { this.setData({ logOpen: !this.data.logOpen }); },
  // v1.8.39：历史配单折叠卡 —— 展开时统计各档位可清理条数
  toggleHist() {
    const open = !this.data.histOpen;
    this.setData({ histOpen: open });
    if (open) this.refreshHistStats();
  },
  refreshHistStats() {
    try {
      const st = chatHist.calcCleanStats();
      this.setData({
        histOpts: st.opts || [],
        histSum: st.total ? ('本机 ' + st.total + ' 条') : '暂无历史'
      });
    } catch (e) { this.setData({ histOpts: [], histSum: '本地已留存' }); }
  },
  // 按时间清理：二次确认后本地删除 + 云端同步删除，再刷新统计
  doCleanHist(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const days = Number(ds.days) || 0;
    const label = String(ds.label || '');
    const opt = (this.data.histOpts || []).find(function (o) { return Number(o.days) === days; }) || { count: 0 };
    if (!days) return;
    if (!opt.count) { wx.showToast({ title: '没有' + label + '的历史', icon: 'none' }); return; }
    const that = this;
    wx.showModal({
      title: '清理' + label + '的历史？',
      content: '将删除 ' + opt.count + ' 条历史配单（本机与云端一起删），删除后不可恢复。当前正在查看的那条会保留。',
      confirmText: '清理', confirmColor: '#EF4444', cancelText: '取消',
      success(res) {
        if (!res || !res.confirm) return;
        try {
          const out = chatHist.cleanBeforeDays(days);
          try {
            if (out.removedIds && out.removedIds.length && typeof ai.histDelete === 'function') {
              Promise.resolve(ai.histDelete(out.removedIds)).catch(function () {});
            }
          } catch (eHD) {}
          wx.showToast({ title: out.removed ? ('已清理 ' + out.removed + ' 条') : '没有可清理的历史', icon: 'none' });
          that.refreshHistStats();
        } catch (e) { wx.showToast({ title: '清理失败', icon: 'none' }); }
      }
    });
  },

  onMode(e) {
    const m = e.currentTarget.dataset.m;
    theme.setMode(m);
    this.setData({ mode: m, modeLabel: this._modeLabel(m) });
    wx.showToast({ title: m === 'dark' ? '已切换夜间' : (m === 'light' ? '已切换日间' : '已跟随系统'), icon: 'none' });
  },

  onTheme(e) {
    const t = theme.normalizeTheme(e.currentTarget.dataset.t);
    theme.setTheme(t);
    this.setData({ theme: t, themeLabel: this._themeLabel(t) });
    const _toast = t === 'christmas' ? '🎄 圣诞主题已开启' : (t === 'newyear' ? '🐑 2027 新年主题已开启' : '已切回通用主题');
    wx.showToast({ title: _toast, icon: 'none' });
  },

  // ── v1.6.30：AI 设置（模型配置 + 知识库）全部收进本页折叠卡 ──
  toggleAi() {
    const open = !this.data.aiOpen;
    this.setData({ aiOpen: open });
    if (open) this.loadAi();
  },
  // v1.6.76：AI 知识库折叠卡（独立于模型设置）；展开时刷新一次入口摘要
  toggleKb() {
    const open = !this.data.kbOpen;
    this.setData({ kbOpen: open });
    if (open) this.refreshKbSum();
  },
  // 知识库条数摘要（全局 + 本公司）—— 给卡片右上角与入口说明用；失败不打扰
  async refreshKbSum() {
    try {
      const r = await ai.kbCount();
      if (r && r.success) {
        // v1.6.106：统计把「小程序知识库」也算进去
        const n = (r.globalCount || 0) + (r.companyCount || 0) + (r.kbbaseCount || 0);
        const err = (r && r.error) || '';
        this.setData({
          kbTotal: n,
          kbSum: n ? ('共 ' + n + ' 条') : (err ? '统计失败' : '暂无条目'),
          // v1.6.76：查失败时把原因写在入口说明里（不再一律显示 0 条让人以为知识库空了）
          kbEntryHint: err ? ('统计失败：' + String(err).slice(0, 40) + '（点进去重试）') : (n ? ('共 ' + n + ' 条，可勾选、编辑、删除') : '还没有知识条目')
        });
      }
    } catch (e) {}
  },
  // v1.6.76：进入「知识库条目」管理页（可勾选 / 编辑 / 删除）
  // v1.6.81：scope=all → 由 kb 页按身份决定（超管：平台知识库 + 公司知识库两段；公司管理员：只有公司知识库）
  // v1.6.83：tab=list → 进来直接停在「知识条目」（搜索 / 列表）
  // v1.6.92：AI 回答反馈统计（超管）
  loadFeedbackStats() {
    const ai = require('../../services/ai');
    if (!ai || typeof ai.feedbackStats !== 'function') return;
    ai.feedbackStats().then((r) => {
      if (r && r.success) this.setData({ fbStats: { up: r.up || 0, down: r.down || 0, total: r.total || 0 }, fbLoaded: true });
      else wx.showToast({ title: (r && r.errMsg) || '暂无统计', icon: 'none' });
    }).catch(() => {});
  },

  openKbManager() {
    wx.navigateTo({ url: '/pages/admin/kb/kb?scope=all&tab=list', fail: function () { wx.showToast({ title: '打不开知识库管理页，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.6.83：进入「上传与维护」（上传 / AI 学习 / 批量导入 / 学习任务进度）
  openKbUpload() {
    wx.navigateTo({ url: '/pages/admin/kb/kb?scope=all&tab=upload', fail: function () { wx.showToast({ title: '打不开知识库管理页，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.8.134：内置配单基线后的后台维护入口（内置知识技能升级 + 动态价库当日价）
  openKbMaintain() {
    wx.navigateTo({ url: '/pages/admin/kb/kb?scope=all&tab=maintain', fail: function () { wx.showToast({ title: '打不开知识库维护页，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.8.15：进入「技能库」（把技能保存到小程序，超管可编辑，按身份开放可见/可调用）
  openSkills() {
    wx.navigateTo({ url: '/pages/admin/skills/skills', fail: function () { wx.showToast({ title: '打不开技能库页面', icon: 'none' }); } });
  },
  // v1.6.135：进入「配单规则库 / 记忆库」
  openRules() {
    wx.navigateTo({ url: '/pages/admin/rules/rules', fail: function () { wx.showToast({ title: '打不开规则库页面，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.6.158：进入「产品关联 / 必配关系」（仅超管）
  openRelations() {
    wx.navigateTo({ url: '/pages/admin/relations/relations', fail: function () { wx.showToast({ title: '打不开产品关联页面，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.6.141：进入「AI 模型表现」（仅超管）
  openModelStats() {
    wx.navigateTo({ url: '/pages/admin/model-stats/model-stats', fail: function () { wx.showToast({ title: '打不开模型表现页面，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.8.48 / v1.8.49：进入「AI 成长中心」（仅超管可见）
  openGrowth() {
    wx.navigateTo({ url: '/pages/admin/growth/growth', fail: function () { wx.showToast({ title: '打不开成长中心页面，请升级到最新版本', icon: 'none' }); } });
  },
  // v1.8.49：普通用户自查自改长期记忆（直达成长中心记忆页，不暴露成长中心其他分区）
  openMyMemory() {
    wx.navigateTo({ url: '/pages/admin/growth/growth?tab=memory', fail: function () { wx.showToast({ title: '打不开记忆管理页面，请升级到最新版本', icon: 'none' }); } });
  },
  setAiTab(e) {
    const t = e.currentTarget.dataset.t;
    if (t === 'admin' && !this.data.isAdmin) return;
    this.setData({ aiTab: t });
    // 切到该段时自动刷新一次余额（已保存 Key 才有）
    if (t === 'my' && this.data.myHasKey) this.refreshBalance({ currentTarget: { dataset: { t: t } } });
    if (t === 'company' && this.data.company && this.data.company.hasKey) this.refreshBalance({ currentTarget: { dataset: { t: t } } });
    if (t === 'admin' && this.data.adHasKey) this.refreshBalance({ currentTarget: { dataset: { t: t } } });
  },
  modeLabelOf(m) { return m === 'my' ? '我的模型' : (m === 'company' ? '公司模型' : '平台模型'); },

  async loadAi() {
    try {
      const res = await ai.getModels();
      if (!res || !res.success) return;
      const d = {};
      if (res.my) {
        d.myIdx = aiIdxOf(res.my.provider);
        // v1.6.33：已保存模型名回显到下拉框（不再只显示默认 deepseek-chat）
        const mp = modelPick(AI_PROVIDER_KEYS[d.myIdx], res.my.model);
        d.myModelOpts = mp.opts; d.myModelIdx = mp.idx; d.myModel = mp.value; d.mySavedModel = res.my.model || '';
        d.myHint = MODEL_HINTS[mp.value] || ''; d.myCost = MODEL_COST[mp.value] || '';
        const vp = visionPick(AI_PROVIDER_KEYS[d.myIdx], res.my.visionModel);
        d.myVisionOpts = vp.opts; d.myVisionIdx = vp.idx; d.myVision = vp.value;
        d.myHasKey = !!res.my.hasKey;
        d.myMask = res.my.hasKey ? '已保存，留空表示不修改' : '';
        // v1.6.52：回显已保存的接口地址；没存过就按当前供应商给默认值
        d.myBaseUrl = res.my.baseUrl || AI_PROVIDER_BASES[AI_PROVIDER_KEYS[d.myIdx]] || '';
      }
      // v1.6.30：company = 所在公司（即使没配模型也有）；有内容才显示编辑表单
      d.company = res.company || null;
      if (res.company) {
        d.coIdx = aiIdxOf(res.company.provider);
        const cop = modelPick(AI_PROVIDER_KEYS[d.coIdx], res.company.model);
        d.coModelOpts = cop.opts; d.coModelIdx = cop.idx; d.coModel = cop.value; d.coSavedModel = res.company.model || '';
        d.coHint = MODEL_HINTS[cop.value] || ''; d.coCost = MODEL_COST[cop.value] || '';
        const cov = visionPick(AI_PROVIDER_KEYS[d.coIdx], res.company.visionModel);
        d.coVisionOpts = cov.opts; d.coVisionIdx = cov.idx; d.coVision = cov.value;
        d.coMask = res.company.hasKey ? '已保存，留空表示不修改' : '';
        d.coBaseUrl = res.company.baseUrl || AI_PROVIDER_BASES[AI_PROVIDER_KEYS[d.coIdx]] || '';
      }
      d.platform = res.platform || null;
      // v1.6.146：按身份开放回显（openRoles 缺失时按 openToAll 反推，兼容老数据）
      if (res.platform) {
        const ors = Array.isArray(res.platform.openRoles)
          ? res.platform.openRoles
          : (res.platform.openToAll ? ['visitor', 'wholesaler', 'dealer'] : []);
        d.adOpenRoleSel = { visitor: ors.indexOf('visitor') >= 0, wholesaler: ors.indexOf('wholesaler') >= 0, dealer: ors.indexOf('dealer') >= 0 };
        d.adOpen = ors.length > 0;
      }
      if (res.platform && res.platform.myRole) { d.myRole = res.platform.myRole; }
      if (res.platform) { d.platOpenForMe = !!res.platform.openForMe; }
      if (typeof res.isSuperAdmin === 'boolean') { d.isAdmin = res.isSuperAdmin; d.isSuperAdmin = res.isSuperAdmin; }
      if (res.kbSwitch && typeof res.kbSwitch.allowCompanyUpload === 'boolean') d.allowCompanyKb = res.kbSwitch.allowCompanyUpload;
      if (res.platform && res.platform.hasKey) {
        d.adHasKey = true; d.adMask = '已保存，留空表示不修改';
        // v1.6.33：平台模型已保存的供应商/模型名也回显到下拉框
        const adi = aiIdxOf(res.platform.provider); d.adIdx = adi;
        const ap = modelPick(AI_PROVIDER_KEYS[adi], res.platform.model);
        d.adModelOpts = ap.opts; d.adModelIdx = ap.idx; d.adModel = ap.value; d.adHint = MODEL_HINTS[ap.value] || ''; d.adCost = MODEL_COST[ap.value] || ''; d.adSavedModel = res.platform.model || '';
        d.adHint = MODEL_HINTS[ap.value] || ''; d.adCost = MODEL_COST[ap.value] || '';
        const av = visionPick(AI_PROVIDER_KEYS[adi], res.platform.visionModel);
        d.adVisionOpts = av.opts; d.adVisionIdx = av.idx; d.adVision = av.value;
        d.adBaseUrl = res.platform.baseUrl || AI_PROVIDER_BASES[AI_PROVIDER_KEYS[adi]] || '';
      } else if (res.platform && !res.platform.available) {
        // 未开放时也回显已保存的供应商（供超管编辑）
        const adi = aiIdxOf(res.platform.provider); d.adIdx = adi;
        const ap = modelPick(AI_PROVIDER_KEYS[adi], res.platform.model);
        d.adModelOpts = ap.opts; d.adModelIdx = ap.idx; d.adModel = ap.value;
        const av = visionPick(AI_PROVIDER_KEYS[adi], res.platform.visionModel);
        d.adVisionOpts = av.opts; d.adVisionIdx = av.idx; d.adVision = av.value;
        d.adBaseUrl = res.platform.baseUrl || AI_PROVIDER_BASES[AI_PROVIDER_KEYS[adi]] || '';
      }
      // v1.6.30：当前使用 —— 以服务端算好的 effectiveMode 对账（本机偏好失效时自动纠正，不再"退出再进变个人模型"）
      if (res.effectiveMode) {
        d.useMode = res.effectiveMode;
        if (ai.getUseMode() !== res.effectiveMode) ai.setUseMode(res.effectiveMode);
      } else {
        d.useMode = ai.getUseMode();
      }
      d.useModeLabel = this.modeLabelOf(d.useMode);
      if (!this.data.isAdmin && this.data.aiTab === 'admin') d.aiTab = 'company';
      this.setData(d);
      // v1.6.43：embedding 配置（仅超管可见；有则可开启语义检索）
      if (this.data.isAdmin) this.loadEmbed();
      // 汇总摘要：当前使用 + 模型名
      const mode = d.useMode || this.data.useMode;
      const curName = mode === 'my' ? ((res.my && res.my.model) || '我的模型') : (mode === 'company' ? ((res.company && res.company.model) || '公司模型') : ((res.platform && res.platform.model) || '平台模型'));
      this.setData({ aiSum: (mode === 'my' ? '我的模型' : mode === 'company' ? '公司模型' : '平台模型') + (res.my || res.company || (res.platform && res.platform.available) ? ' · ' + curName : '') });
    } catch (e) { /* 忽略，页面保留上次值 */ }
  },

  // ── 我的模型 ──
  // v1.6.33：供应商切换 → 模型名/识图候选跟着换（选中的是新供应商的默认模型）
  onMyProvider(e) {
    const i = Number(e.detail.value); const pk = AI_PROVIDER_KEYS[i] || 'deepseek';
    const opts = AI_PROVIDER_MODEL_OPTIONS[pk] || []; const vopts = AI_PROVIDER_VISION_OPTIONS[pk] || [''];
    const mv0 = opts[0] || AI_PROVIDER_MODELS[pk] || '';
    this.setData({ myIdx: i, myModelOpts: opts, myModelIdx: 0, myModelTyping: false, myModel: mv0, myHint: MODEL_HINTS[mv0] || '', myCost: MODEL_COST[mv0] || '', myVisionOpts: vopts, myVisionIdx: 0, myVision: '', myBaseUrl: AI_PROVIDER_BASES[pk] || '' });
  },
  onMyKey(e) {
    const v = e.detail.value;
    // v1.6.30：保存后输入框里是掩码（如 sk-a••••••••5678）——用户没动它就按空处理，不能把掩码当新 Key 保存
    const real = _isMask(v) ? '' : v;
    const patch = { myKey: real, myMasked: false };
    // v1.6.54：粘贴 sk-sp- Key 自动切到 Token Plan 地址
    patch.myBaseUrl = autoBaseForQwenKey(this.data.myIdx, real, this.data.myBaseUrl, AI_PROVIDER_BASES.qwen);
    this.setData(patch);
  },
  onMyModel(e) { const i = Number(e.detail.value); const v = (this.data.myModelOpts || [])[i] || this.data.myModel; this.setData({ myModelIdx: i, myModelTyping: false, myModel: v, myHint: MODEL_HINTS[v] || '', myCost: MODEL_COST[v] || '' }); },
  // v1.6.36：手动输入模型名（下拉候选里没有的最新/自定义模型也能用）
  onMyModelInput(e) {
    const v = String(e.detail.value || '').trim();
    this.setData({ myModel: e.detail.value, myModelTyping: true, myModelIdx: Math.max(0, (this.data.myModelOpts || []).indexOf(v)), myHint: MODEL_HINTS[v] || '', myCost: MODEL_COST[v] || '' });
  },
  onMyVision(e) { const i = Number(e.detail.value); this.setData({ myVisionIdx: i, myVision: (this.data.myVisionOpts || [])[i] || '' }); },
  async saveMine() {
    const model = (this.data.myModel || '').trim();
    if (!model) { wx.showToast({ title: '请填写模型名', icon: 'none' }); return; }
    if (!this.data.myKey && !this.data.myHasKey) { wx.showToast({ title: '请填写 API Key', icon: 'none' }); return; }
    wx.showLoading({ title: '保存中…' });
    try {
      const r = await ai.saveMine({ provider: AI_PROVIDER_KEYS[this.data.myIdx], model: model, visionModel: this.data.myVision, baseUrl: (this.data.myBaseUrl || '').trim(), apiKey: _isMask(this.data.myKey) ? '' : this.data.myKey });
      wx.hideLoading();
      if (r && r.success) {
        wx.showToast({ title: '已保存', icon: 'success' });
        // v1.6.30：保存后输入框显示星号（掩码），不再清空后只显示 placeholder；且不擅自改「当前使用」（用户选了什么就是什么）
        this.setData({ myKey: ai.maskKey(this.data.myKey), myHasKey: true, myMasked: true });
        this.loadAi();
      } else wx.showModal({ title: '保存失败', content: (r && r.errMsg) || '请重试', showCancel: false });
    } catch (e) { wx.hideLoading(); wx.showModal({ title: '保存失败', content: (e && e.message) || '网络异常', showCancel: false }); }
  },
  async removeMine() {
    wx.showLoading({ title: '删除中…' });
    try { await ai.deleteMine(); wx.hideLoading(); this.setData({ myHasKey: false, myKey: '', myVision: '', myMask: '', myMasked: false }); wx.showToast({ title: '已删除', icon: 'none' }); this.loadAi(); }
    catch (e) { wx.hideLoading(); wx.showToast({ title: '删除失败', icon: 'none' }); }
  },

  // ── 公司模型 ──
  onCoProvider(e) {
    const i = Number(e.detail.value); const pk = AI_PROVIDER_KEYS[i] || 'deepseek';
    const opts = AI_PROVIDER_MODEL_OPTIONS[pk] || []; const vopts = AI_PROVIDER_VISION_OPTIONS[pk] || [''];
    const cv0 = opts[0] || AI_PROVIDER_MODELS[pk] || '';
    this.setData({ coIdx: i, coModelOpts: opts, coModelIdx: 0, coModelTyping: false, coModel: cv0, coHint: MODEL_HINTS[cv0] || '', coCost: MODEL_COST[cv0] || '', coVisionOpts: vopts, coVisionIdx: 0, coVision: '', coBaseUrl: AI_PROVIDER_BASES[pk] || '' });
  },
  onCoKey(e) {
    const v = e.detail.value; const real = _isMask(v) ? '' : v;
    this.setData({ coKey: real, coMasked: false, coBaseUrl: autoBaseForQwenKey(this.data.coIdx, real, this.data.coBaseUrl, AI_PROVIDER_BASES.qwen) });
  },
  onCoModel(e) { const i = Number(e.detail.value); const v = (this.data.coModelOpts || [])[i] || this.data.coModel; this.setData({ coModelIdx: i, coModelTyping: false, coModel: v, coHint: MODEL_HINTS[v] || '', coCost: MODEL_COST[v] || '' }); },
  onCoModelInput(e) {
    const v = String(e.detail.value || '').trim();
    this.setData({ coModel: e.detail.value, coModelTyping: true, coModelIdx: Math.max(0, (this.data.coModelOpts || []).indexOf(v)), coHint: MODEL_HINTS[v] || '', coCost: MODEL_COST[v] || '' });
  },
  onCoVision(e) { const i = Number(e.detail.value); this.setData({ coVisionIdx: i, coVision: (this.data.coVisionOpts || [])[i] || '' }); },
  async saveCompany() {
    if (!this.data.company || !this.data.company.canEdit) { wx.showToast({ title: '仅公司管理员可配置', icon: 'none' }); return; }
    const model = (this.data.coModel || '').trim();
    if (!model) { wx.showToast({ title: '请填写模型名', icon: 'none' }); return; }
    if (!this.data.coKey && !(this.data.company && this.data.company.hasKey)) { wx.showToast({ title: '请填写 API Key', icon: 'none' }); return; }
    wx.showLoading({ title: '保存中…' });
    try {
      const r = await ai.saveCompany({ provider: AI_PROVIDER_KEYS[this.data.coIdx], model: model, visionModel: this.data.coVision, baseUrl: (this.data.coBaseUrl || '').trim(), apiKey: _isMask(this.data.coKey) ? '' : this.data.coKey });
      wx.hideLoading();
      if (r && r.success) { wx.showToast({ title: '已保存', icon: 'success' }); this.setData({ coKey: ai.maskKey(this.data.coKey), coMasked: true }); this.loadAi(); }
      else wx.showModal({ title: '保存失败', content: (r && r.errMsg) || '请重试', showCancel: false });
    } catch (e) { wx.hideLoading(); wx.showModal({ title: '保存失败', content: (e && e.message) || '网络异常', showCancel: false }); }
  },
  async removeCompany() {
    wx.showLoading({ title: '删除中…' });
    try { await ai.deleteCompanyModel(); wx.hideLoading(); this.setData({ coKey: '', coMask: '', coMasked: false }); this.loadAi(); wx.showToast({ title: '已删除', icon: 'none' }); }
    catch (e) { wx.hideLoading(); wx.showToast({ title: '删除失败', icon: 'none' }); }
  },

  // ── 平台模型 ──
  onAdProvider(e) {
    const i = Number(e.detail.value); const pk = AI_PROVIDER_KEYS[i] || 'deepseek';
    const opts = AI_PROVIDER_MODEL_OPTIONS[pk] || []; const vopts = AI_PROVIDER_VISION_OPTIONS[pk] || [''];
    const av0 = opts[0] || AI_PROVIDER_MODELS[pk] || '';
    this.setData({ adIdx: i, adModelOpts: opts, adModelIdx: 0, adModelTyping: false, adModel: av0, adHint: MODEL_HINTS[av0] || '', adCost: MODEL_COST[av0] || '', adVisionOpts: vopts, adVisionIdx: 0, adVision: '', adBaseUrl: AI_PROVIDER_BASES[pk] || '' });
  },
  onAdKey(e) {
    const v = e.detail.value; const real = _isMask(v) ? '' : v;
    this.setData({ adKey: real, adMasked: false, adBaseUrl: autoBaseForQwenKey(this.data.adIdx, real, this.data.adBaseUrl, AI_PROVIDER_BASES.qwen) });
  },
  onAdModel(e) { const i = Number(e.detail.value); const v = (this.data.adModelOpts || [])[i] || this.data.adModel; this.setData({ adModelIdx: i, adModelTyping: false, adModel: v, adHint: MODEL_HINTS[v] || '', adCost: MODEL_COST[v] || '' }); },
  onAdModelInput(e) {
    const v = String(e.detail.value || '').trim();
    this.setData({ adModel: e.detail.value, adModelTyping: true, adModelIdx: Math.max(0, (this.data.adModelOpts || []).indexOf(v)), adHint: MODEL_HINTS[v] || '', adCost: MODEL_COST[v] || '' });
  },
  onAdVision(e) { const i = Number(e.detail.value); this.setData({ adVisionIdx: i, adVision: (this.data.adVisionOpts || [])[i] || '' }); },
  onAdOpen(e) { this.setData({ adOpen: !!e.detail.value }); },
  // v1.6.146：按身份开放 —— 点一下切换该身份的勾选状态
  toggleAdOpenRole(e) {
    const k = e.currentTarget.dataset.k;
    if (!k) return;
    const sel = Object.assign({}, this.data.adOpenRoleSel || {});
    sel[k] = !sel[k];
    this.setData({ adOpenRoleSel: sel });
  },

  // ── v1.6.52：接口地址（baseUrl）—— 千问 Token Plan 套餐必须换专属地址 ──
  onMyBaseUrl(e) { this.setData({ myBaseUrl: e.detail.value }); },
  onCoBaseUrl(e) { this.setData({ coBaseUrl: e.detail.value }); },
  onAdBaseUrl(e) { this.setData({ adBaseUrl: e.detail.value }); },
  // 一键填入千问 Token Plan 专属地址（sk-sp- 开头的 Key 用），data-t: my | company | admin
  useTokenPlanUrl(e) {
    const t = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.t) || 'my';
    const key = (t === 'company' ? 'coBaseUrl' : t === 'admin' ? 'adBaseUrl' : 'myBaseUrl');
    const patch = {}; patch[key] = QWEN_TOKENPLAN_BASE;
    this.setData(patch);
    wx.showToast({ title: '已填入 Token Plan 专属地址', icon: 'none' });
  },
  // 一键恢复千问「按量付费」默认地址（sk- 开头的 Key 用）
  useQwenDefaultUrl(e) {
    const t = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.t) || 'my';
    const key = (t === 'company' ? 'coBaseUrl' : t === 'admin' ? 'adBaseUrl' : 'myBaseUrl');
    const patch = {}; patch[key] = AI_PROVIDER_BASES.qwen;
    this.setData(patch);
    wx.showToast({ title: '已恢复按量付费默认地址', icon: 'none' });
  },
  async saveAdmin() {
    if (!this.data.isAdmin) return;
    const model = (this.data.adModel || '').trim();
    if (!model) { wx.showToast({ title: '请填写模型名', icon: 'none' }); return; }
    if (!this.data.adKey && !this.data.adHasKey) { wx.showToast({ title: '请填写 API Key', icon: 'none' }); return; }
    wx.showLoading({ title: '保存中…' });
    try {
      const _sel = this.data.adOpenRoleSel || {};
      const _openRoles = ['visitor', 'wholesaler', 'dealer'].filter(function (k) { return !!_sel[k]; });
      const r = await ai.savePlatform({ provider: AI_PROVIDER_KEYS[this.data.adIdx], model: model, visionModel: this.data.adVision, baseUrl: (this.data.adBaseUrl || '').trim(), apiKey: _isMask(this.data.adKey) ? '' : this.data.adKey, enabled: true, openRoles: _openRoles });
      wx.hideLoading();
      if (r && r.success) { wx.showToast({ title: '已保存', icon: 'success' }); this.setData({ adKey: ai.maskKey(this.data.adKey), adHasKey: true, adMasked: true }); this.loadAi(); }
      else wx.showModal({ title: '保存失败', content: (r && r.errMsg) || '请重试', showCancel: false });
    } catch (e) { wx.hideLoading(); wx.showModal({ title: '保存失败', content: (e && e.message) || '网络异常', showCancel: false }); }
  },

  // ── 测试连接（v1.6.3）──
  _testSet(tkey, patch) {
    const t = Object.assign({}, this.data.test);
    t[tkey] = Object.assign({}, t[tkey], patch);
    this.setData({ test: t });
  },
  async _runTest(tkey, cfg) {
    if (this.data.test[tkey].loading) return;
    this._testSet(tkey, { loading: true, ok: false, msg: '' });
    try {
      const r = await ai.testModel(Object.assign({ target: tkey }, cfg));
      if (r && r.success) {
        if (r.ok) this._testSet(tkey, { loading: false, ok: true, msg: '连接成功 · 模型 ' + (r.model || '') + (r.reply ? '（回复：' + r.reply + '）' : '') });
        else this._testSet(tkey, { loading: false, ok: false, msg: '连接失败：' + (r.errMsg || '请检查配置') });
      } else this._testSet(tkey, { loading: false, ok: false, msg: '测试失败：' + ((r && r.errMsg) || '请重试') });
    } catch (e) { this._testSet(tkey, { loading: false, ok: false, msg: '测试失败：' + ((e && e.message) || '网络异常') }); }
  },
  testMine() { this._runTest('my', { provider: AI_PROVIDER_KEYS[this.data.myIdx], model: this.data.myModel, baseUrl: (this.data.myBaseUrl || '').trim(), apiKey: _isMask(this.data.myKey) ? '' : (this.data.myKey || '') }); },
  testCompany() {
    if (!this.data.company || !this.data.company.canEdit) { wx.showToast({ title: '仅公司管理员可测试', icon: 'none' }); return; }
    this._runTest('company', { provider: AI_PROVIDER_KEYS[this.data.coIdx], model: this.data.coModel, baseUrl: (this.data.coBaseUrl || '').trim(), apiKey: _isMask(this.data.coKey) ? '' : (this.data.coKey || '') });
  },
  testAdmin() {
    if (!this.data.isAdmin) return;
    this._runTest('admin', { provider: AI_PROVIDER_KEYS[this.data.adIdx], model: this.data.adModel, baseUrl: (this.data.adBaseUrl || '').trim(), apiKey: _isMask(this.data.adKey) ? '' : (this.data.adKey || '') });
  },

  // ── v1.6.43：语义检索（embedding）配置 ──
  _embProviderIdx(key) { const i = EMB_PROVIDERS.findIndex(function (x) { return x.key === key; }); return i >= 0 ? i : 0; },
  async loadEmbed() {
    try {
      const r = await ai.getEmbed();
      if (!r || !r.success) return;
      const idx = this._embProviderIdx(r.provider);
      const prov = EMB_PROVIDERS[idx];
      const ms = prov.models.slice();
      const cur = r.model || ms[0];
      if (cur && ms.indexOf(cur) < 0) ms.unshift(cur);
      this.setData({
        embIdx: idx, embModelOpts: ms, embModelIdx: Math.max(0, ms.indexOf(cur)), embModel: cur,
        embBaseUrl: r.baseUrl || prov.baseUrl, embHasKey: !!r.hasKey, embEnabled: !!r.enabled,
        embFallbackFrom: r.fallbackFrom || '',
        embKey: '', embMasked: false
      });
    } catch (e) {}
  },
  // v1.6.75：检查语义检索到底在不在用（配置 / 回退 / 知识条目带向量比例 / 上次检索是否走语义）
  async checkEmbedDiag() {
    wx.showLoading({ title: '检查中…' });
    try {
      const r = await ai.embedDiag();
      wx.hideLoading();
      if (!r || !r.success) { this.setData({ embDiag: { checked: true, ok: false, text: (r && r.errMsg) || '查询失败' } }); return; }
      const total = Number(r.kbTotal) || 0;
      const withEmb = Number(r.kbWithEmb) || 0;
      if (!r.hasKey) {
        this.setData({ embDiag: { checked: true, ok: false, text: '未配置 embedding Key —— 现在检索走关键词，语义检索没在用。' } });
        return;
      }
      if (r.fallbackFrom) {
        this.setData({ embDiag: { checked: true, ok: false, text: '没有单独配置 embedding，正回退用平台模型的 Key（平台模型是 ' + (r.provider || '') + '）——不一定支持 embedding。建议单独填通义/智谱的 Key。' } });
        return;
      }
      if (!r.enabled) {
        this.setData({ embDiag: { checked: true, ok: false, text: 'embedding 已配置但处于关闭状态（enabled=false）——语义检索没在用。' } });
        return;
      }
      if (total > 0 && withEmb === 0) {
        this.setData({ embDiag: { checked: true, ok: false, text: '语义检索已配置，但知识库 ' + total + ' 条里没有一条带向量 —— 老知识是配置前学的。请重新上传/重新学习知识，之后新条目才带向量。' } });
        return;
      }
      const pct = total ? Math.round(withEmb * 100 / total) : 0;
      const extra = r.lastEmbUsed === true ? '上次回答走了语义检索。' : (r.lastEmbUsed === false ? '上次回答没有走语义（可能命中为 0 或回落关键词）。' : '');
      this.setData({ embDiag: { checked: true, ok: true, text: '语义检索在用：知识库 ' + total + ' 条，其中 ' + withEmb + ' 条带向量（' + pct + '%）。' + extra + (pct < 100 ? '未带向量的老条目只能靠关键词命中，建议重新学习一遍。' : '') } });
    } catch (e) {
      wx.hideLoading();
      this.setData({ embDiag: { checked: true, ok: false, text: '检查失败：' + ((e && e.message) || '网络异常') } });
    }
  },
  // v1.6.122：★ 补向量改为「建任务 + 轮询进度」—— 之前一轮同步 20 条调外部 API 必超 3 秒。
  //   现在：第一次只建任务（毫秒级），然后每 1.2 秒轮询 reembedPoll；没到「已完成」就顺手推一片（≤2.2s / 10 条）。
  async backfillEmb() {
    if (this.data.embBackfill.loading) return;
    this.setData({ embBackfill: { loading: true, ok: false, msg: '正在补向量…' } });
    try {
      const st = await ai.reembedAll();
      if (!st || !st.success) {
        this.setData({ embBackfill: { loading: false, ok: false, msg: (st && st.errMsg) || '补向量失败' } });
        return;
      }
      if (st.finished || !st.taskId) {
        this.setData({ embBackfill: { loading: false, ok: true, msg: '没有需要补向量的条目（已全部有向量）。' } });
        this.checkEmbedDiag();
        return;
      }
      const taskId = st.taskId;
      let done = 0, fail = 0, remain = st.remain || 0;
      for (let round = 0; round < 400; round++) {
        // 轮询进度（毫秒级）
        let pr = null;
        try { pr = await ai.reembedPoll(taskId); } catch (eP) { pr = null; }
        if (pr && pr.success) {
          done = pr.done || 0; fail = pr.fail || 0; remain = pr.remain || 0;
          this.setData({ embBackfill: { loading: true, ok: true, msg: '已补 ' + done + ' 条，剩余约 ' + remain + ' 条…' } });
          if (pr.finished) break;
        }
        // 推一片（带 taskId，≤2.2s / ≤10 条）
        let adv = null;
        try { adv = await ai.reembedAll({ taskId: taskId }); } catch (eA) { adv = null; }
        if (adv && adv.success) {
          done = adv.totalDone != null ? adv.totalDone : done;
          fail = adv.totalFail != null ? adv.totalFail : fail;
          remain = adv.remain != null ? adv.remain : remain;
          if (adv.finished) break;
        }
        if (remain <= 0) break;
        await new Promise(function (r) { setTimeout(r, 600); });
      }
      const tail = fail ? ('；失败 ' + fail + ' 条（多半是模型额度/网络问题，可再点一次）') : '';
      this.setData({ embBackfill: { loading: false, ok: fail === 0, msg: '补向量完成：成功 ' + done + ' 条' + tail + '。之后检索会同时比对语义向量与关键词。' } });
      this.checkEmbedDiag();
    } catch (e) {
      this.setData({ embBackfill: { loading: false, ok: false, msg: '补向量失败：' + ((e && e.message) || '网络异常') } });
    }
  },

  onEmbProvider(e) {
    const i = Number(e.detail.value); const p = EMB_PROVIDERS[i] || EMB_PROVIDERS[0];
    this.setData({ embIdx: i, embModelOpts: p.models, embModelIdx: 0, embModel: p.models[0] || '', embBaseUrl: p.baseUrl, embMasked: false });
  },
  onEmbModel(e) { const i = Number(e.detail.value); this.setData({ embModelIdx: i, embModel: (this.data.embModelOpts || [])[i] || this.data.embModel }); },
  onEmbKey(e) { const v = e.detail.value; this.setData({ embKey: _isMask(v) ? '' : v, embMasked: false }); },
  onEmbBaseUrl(e) { this.setData({ embBaseUrl: e.detail.value }); },
  async saveEmbed() {
    if (!this.data.isAdmin) return;
    const model = (this.data.embModel || '').trim();
    if (!model) { wx.showToast({ title: '请填写 embedding 模型名', icon: 'none' }); return; }
    if (!this.data.embKey && !this.data.embHasKey) { wx.showToast({ title: '请填写 embedding API Key', icon: 'none' }); return; }
    wx.showLoading({ title: '保存中…' });
    try {
      const r = await ai.saveEmbed({ provider: EMB_PROVIDERS[this.data.embIdx].key, model: model, baseUrl: this.data.embBaseUrl, apiKey: _isMask(this.data.embKey) ? '' : this.data.embKey });
      wx.hideLoading();
      if (r && r.success) { wx.showToast({ title: '已保存，语义检索生效（需重新上传知识才有向量）', icon: 'none', duration: 2500 }); this.setData({ embKey: this.data.embKey ? ai.maskKey(this.data.embKey) : '', embHasKey: true, embEnabled: true, embMasked: !!this.data.embKey }); this.loadEmbed(); }
      else wx.showModal({ title: '保存失败', content: (r && r.errMsg) || '请重试', showCancel: false });
    } catch (e) { wx.hideLoading(); wx.showModal({ title: '保存失败', content: (e && e.message) || '网络异常', showCancel: false }); }
  },
  async testEmbed() {
    if (this.data.embTest.loading) return;
    // v1.6.55：Token Plan（sk-sp-）套餐不支持 Embedding，前端先拦一道，直接给可操作提示
    const rawKey = _isMask(this.data.embKey) ? '' : this.data.embKey;
    if (EMB_PROVIDERS[this.data.embIdx].key === 'qwen' && rawKey.indexOf('sk-sp-') === 0) {
      this.setData({ embTest: { loading: false, ok: false, msg: '失败：Token Plan 套餐 Key（sk-sp-）不支持 Embedding，请改用百炼「按量付费」的 sk- Key，地址保持 dashscope 默认；或不配语义检索用关键词检索。' } });
      return;
    }
    const t = Object.assign({}, this.data.embTest, { loading: true, ok: false, msg: '' });
    this.setData({ embTest: t });
    try {
      const r = await ai.testEmbed({ provider: EMB_PROVIDERS[this.data.embIdx].key, model: this.data.embModel, baseUrl: this.data.embBaseUrl, apiKey: _isMask(this.data.embKey) ? '' : this.data.embKey });
      if (r && r.success && r.ok) this.setData({ embTest: { loading: false, ok: true, msg: '连通成功 · 维度 ' + (r.dim || 0) + ' · ' + (r.ms || 0) + 'ms' } });
      else this.setData({ embTest: { loading: false, ok: false, msg: '失败：' + ((r && r.errMsg) || '请检查配置') } });
    } catch (e) { this.setData({ embTest: { loading: false, ok: false, msg: '失败：' + ((e && e.message) || '网络异常') } }); }
  },

  // ── v1.6.30：余额查询（按段刷新；点击「刷新余额」）──
  _balSet(tkey, patch) {
    const b = Object.assign({}, this.data.bal);
    b[tkey] = Object.assign({}, b[tkey], patch);
    this.setData({ bal: b });
  },
  async refreshBalance(e) {
    const tkey = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.t) || this.data.aiTab || 'my';
    if (this.data.bal[tkey] && this.data.bal[tkey].loading) return;
    let cfg = { target: tkey };
    if (tkey === 'my') { if (!this.data.myHasKey) return; cfg.provider = AI_PROVIDER_KEYS[this.data.myIdx]; }
    else if (tkey === 'company') { if (!(this.data.company && this.data.company.hasKey)) return; cfg.provider = AI_PROVIDER_KEYS[this.data.coIdx]; }
    else { if (!this.data.adHasKey) return; cfg.provider = AI_PROVIDER_KEYS[this.data.adIdx]; }
    this._balSet(tkey, { loading: true, msg: '' });
    try {
      const r = await ai.getBalance(cfg);
      if (r && r.success && r.ok && r.balance && r.balance.text) this._balSet(tkey, { loading: false, text: r.balance.text, msg: '' });
      else this._balSet(tkey, { loading: false, text: '', msg: (r && (r.errMsg || (r.balance && r.balance.text))) || '暂无余额信息' });
    } catch (err) { this._balSet(tkey, { loading: false, text: '', msg: (err && err.message) || '余额查询失败' }); }
  },

  // 当前使用切换（本机偏好）
  setUse(e) {
    const m = e.currentTarget.dataset.m;
    // v1.6.136：平台模型开放后，普通用户也可主动勾选（超管始终可选，便于配置后切换）
    if (m === 'admin' && !this.data.isAdmin && !(this.data.platform && this.data.platform.available)) { wx.showToast({ title: '平台模型未对你的身份开放', icon: 'none' }); return; }
    if (m === 'company' && !this.data.company) { wx.showToast({ title: '你还没有加入公司', icon: 'none' }); return; }
    if (m === 'my' && !this.data.myHasKey) { wx.showToast({ title: '请先保存我的模型', icon: 'none' }); return; }
    if (m === 'company' && this.data.company && !this.data.company.hasKey) { wx.showToast({ title: '公司模型尚未配置', icon: 'none' }); return; }
    ai.setUseMode(m);
    this.setData({ useMode: m, useModeLabel: this.modeLabelOf(m) });
    wx.showToast({ title: '已切换为' + this.modeLabelOf(m), icon: 'none' });
  },

  // v1.6.64：超管由白名单（config.platformSuper）直接登记，设置页不再提供「登记为超级管理员」认领入口。
  onShow() {
    const that = this;
    // v1.6.81：进页面就把超管身份定下来（原来只有 loadAi 成功才写 isAdmin → 没展开模型卡时 isAdmin 恒 false，
    //   知识库入口/标题会按「非超管」走）
    try {
      const g = (getApp && getApp().globalData) || {};
      if (g.isSuper === true) that.setData({ isAdmin: true, isSuperAdmin: true });
    } catch (e) {}
    waitReady().then(function () {
      // v1.6.76：修正 isCompanyAdminUser 从未赋值（恒 false）→ 公司管理员进知识库入口被当成超管跳到全局库被拦
      try { that.setData({ isCompanyAdminUser: !!isCompanyAdmin() }); } catch (e) {}
      try {
        const g2 = (getApp && getApp().globalData) || {};
        if (g2.isSuper === true) that.setData({ isAdmin: true, isSuperAdmin: true });
      } catch (e) {}
      // v1.6.30：AI 设置（展开过才加载；首次展开时也会加载）
      if (that.data.aiOpen) that.loadAi();
      // v1.6.76：知识库折叠卡摘要（每次回来刷新，学完知识回来能看到条数变化）
      that.refreshKbSum();
      if (that.data.kbOpen) that.refreshKbSum();
      // v1.8.11：进入设置页即拉一次待审角标，并每 20s 刷新（管理员「接到推送」后入口出现数字角标）
      that.loadKbPendingCount();
      if (that._kbBadgeTimer) clearInterval(that._kbBadgeTimer);
      that._kbBadgeTimer = setInterval(function () { that.loadKbPendingCount(); }, 60000);
    });
  },
  onHide() {
    if (this._kbBadgeTimer) { clearInterval(this._kbBadgeTimer); this._kbBadgeTimer = null; }
  },
  onUnload() {
    if (this._kbBadgeTimer) { clearInterval(this._kbBadgeTimer); this._kbBadgeTimer = null; }
  },
  loadKbPendingCount() {
    const that = this;
    if (!this.data.isAdmin && !this.data.isCompanyAdminUser) return;
    const ai = require('../../services/ai');
    Promise.resolve(ai.kbPendingCount()).then(function (r) {
      if (!r || !r.success) return;
      that.setData({
        kbGlobalPending: Number(r.globalCount) || 0,
        kbCompanyPending: Number(r.companyCount) || 0,
        kbPendingTotal: (Number(r.globalCount) || 0) + (Number(r.companyCount) || 0)
      });
    }).catch(function () {});
  },
  openKbReview() {
    const sc = this.data.isAdmin ? 'global' : 'company';
    wx.navigateTo({
      url: '/pages/admin/kb/kb?scope=' + sc + '&tab=list&openReview=1',
      fail: function () { wx.showToast({ title: '打不开知识沉淀审阅', icon: 'none' }); }
    });
  },

  // ── 发给开发者 ──────────────────────────────────────────────
  onFbText(e) { this.setData({ fbText: e.detail.value }); },

  addFbImage() {
    const left = 4 - this.data.fbImages.length;
    if (left <= 0) return;
    wx.chooseMedia({
      count: left,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: (res) => {
        const add = (res.tempFiles || []).map((f) => f.tempFilePath);
        this.setData({ fbImages: this.data.fbImages.concat(add).slice(0, 4) });
      }
    });
  },

  removeFbImage(e) {
    const i = Number(e.currentTarget.dataset.i);
    const arr = this.data.fbImages.slice();
    arr.splice(i, 1);
    this.setData({ fbImages: arr });
  },

  previewFbImage(e) {
    const i = Number(e.currentTarget.dataset.i);
    const cur = this.data.fbImages[i];
    if (cur) wx.previewImage({ current: cur, urls: this.data.fbImages });
  },

  // ── 提交运行日志（v1.5.114：合并原「发给开发者」）────────────
  // 一次点击 = 最近 80 条日志 + 问题说明 + 最多 4 张截图，共用 submitLog 通道。
  async submitLogs() {
    if (this.data.fbBusy) return;
    this.setData({ fbBusy: true });
    const { fbText, fbImages } = this.data;
    const app = getApp();
    const gd = (app && app.globalData) || {};
    let route = '';
    try {
      const ps = getCurrentPages();
      route = (ps.length && ps[ps.length - 1] && ps[ps.length - 1].route) || '';
    } catch (e) { /* 取不到就不带 */ }
    let sys = {};
    try { sys = wx.getSystemInfoSync() || {}; } catch (e) { /* 兼容旧基础库 */ }
    const logs = applog.recent(80);
    wx.showLoading({ title: '提交日志中…', mask: true });
    try {
      // 截图先传云存储，fileID 与日志同一条提交，云端落 feedback 集合，企微里也能一起看到
      const fileIDs = [];
      for (let i = 0; i < fbImages.length; i++) {
        const ext = /\.png$/i.test(fbImages[i]) ? 'png' : 'jpg';
        const up = await wx.cloud.uploadFile({
          cloudPath: 'feedback/' + Date.now() + '-' + i + '.' + ext,
          filePath: fbImages[i]
        });
        fileIDs.push(up.fileID);
      }
      const res = await callFunction('notifyAdmin', {
        action: 'submitLog',
        logs: logs,
        text: fbText.trim(),
        images: fileIDs,
        ctx: {
          route: route,
          role: gd.role || '',
          nick: gd.realName || (gd.userInfo && gd.userInfo.nickName) || '',
          company: gd.company || '',
          model: sys.model || '',
          system: sys.system || '',
          SDKVersion: sys.SDKVersion || '',
          wxVersion: sys.version || ''
        }
      });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '提交失败');
      this.setData({ fbText: '', fbImages: [] });
      wx.showToast({ title: res.pushed === false ? '已保存（推送未配置）' : '日志已提交，谢谢反馈', icon: 'success' });
    } catch (err) {
      wx.hideLoading();
      wx.showModal({ title: '日志提交失败', content: String((err && err.message) || err), showCancel: false });
    } finally {
      this.setData({ fbBusy: false });
    }
  }
}));
