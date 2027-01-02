// services/ai.js
// AI 配单 · 前端云函数封装（v1.6.0）
// · aiConfig：模型配置（我的/公司/管理员）、知识库、用量
// · aiChat：提交任务 + 轮询（客户端 3s 上限，长任务走异步 + 轮询）
const { callFunction } = require('../utils/cloud');

const USE_MODE_KEY = 'ai.useMode'; // 当前选用：my | company | admin

function getUseMode() {
  try { return wx.getStorageSync(USE_MODE_KEY) || 'admin'; } catch (e) { return 'admin'; }
}
function setUseMode(m) {
  const v = (m === 'my' || m === 'company' || m === 'admin') ? m : 'admin';
  try { wx.setStorageSync(USE_MODE_KEY, v); } catch (e) {}
  return v;
}

// ── 模型配置 ────────────────────────────────────────────────
function getModels() {
  return callFunction('aiConfig', { scopeGroup: 'model', action: 'getMy', useMode: getUseMode() });
}
function saveMine(cfg) {
  return callFunction('aiConfig', { scopeGroup: 'model', action: 'saveMine', provider: cfg.provider, model: cfg.model, visionModel: cfg.visionModel || '', baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '' });
}
function deleteMine() { return callFunction('aiConfig', { scopeGroup: 'model', action: 'deleteMine' }); }
function savePlatform(cfg) {
  // v1.6.146：平台模型按身份开放 —— openRoles: ['visitor','wholesaler','dealer']（不传则后端保留原值）
  const data = { scopeGroup: 'model', action: 'savePlatform', provider: cfg.provider, model: cfg.model, visionModel: cfg.visionModel || '', baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '', enabled: cfg.enabled !== false };
  if (Array.isArray(cfg.openRoles)) data.openRoles = cfg.openRoles;
  else if (cfg.openToAll !== undefined) data.openToAll = !!cfg.openToAll;
  return callFunction('aiConfig', data);
}
function togglePlatformOpen(open) {
  return callFunction('aiConfig', { scopeGroup: 'model', action: 'togglePlatformOpen', open: !!open });
}
function saveCompany(cfg) {
  return callFunction('aiConfig', { scopeGroup: 'model', action: 'saveCompany', provider: cfg.provider, model: cfg.model, visionModel: cfg.visionModel || '', baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '' });
}
function deleteCompanyModel() { return callFunction('aiConfig', { scopeGroup: 'model', action: 'deleteCompanyModel' }); }
// v1.6.3：测试模型连通性（target: my|company|admin；provider/model/baseUrl/apiKey 可传表单里未保存的值）
function testModel(cfg) {
  return callFunction('aiConfig', {
    scopeGroup: 'model', action: 'test',
    target: cfg.target || 'my',
    provider: cfg.provider || '',
    model: cfg.model || '',
    baseUrl: cfg.baseUrl || '',
    apiKey: cfg.apiKey || ''
  });
}

// v1.6.43：语义检索（embedding）配置：超管在 AI 设置里配置通义 / 智谱的 embedding Key
function getEmbed() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'getEmbed' }); }
function saveEmbed(cfg) {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'saveEmbed', provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '' });
}
function testEmbed(cfg) {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'testEmbed', provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '' });
}
// v1.6.75：语义检索现状诊断（是否真在用：配置/回退/知识带向量比例/上次检索是否走语义）
function embedDiag() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'embedDiag' }); }
// v1.6.75：给「已学过但没向量」的老知识补算向量（每轮最多 40 条，返回 done/fail/remain）
function reembedAll(opts) {
  // v1.6.122：不带 taskId = 首次建任务（毫秒级）；带 taskId = 推进一片（≤2.2s）
  opts = opts || {};
  const data = { scopeGroup: 'kb', action: 'reembedAll' };
  if (opts.taskId) data.taskId = opts.taskId;
  return callFunction('aiConfig', data);
}
function reembedPoll(taskId) { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'reembedPoll', taskId: taskId }); }

// v1.6.30：查询某个模型配置的余额（target: my|company|admin）
function getBalance(cfg) {
  return callFunction('aiConfig', {
    scopeGroup: 'model', action: 'balance',
    target: (cfg && cfg.target) || 'my',
    provider: (cfg && cfg.provider) || '',
    baseUrl: (cfg && cfg.baseUrl) || '',
    apiKey: (cfg && cfg.apiKey) || ''
  });
}
// v1.6.30：密钥掩码（只露前 4 后 4；用于保存后输入框显示星号）
function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 8) return '********';
  return s.slice(0, 4) + '••••••••' + s.slice(-4);
}

// ── 知识库 ──────────────────────────────────────────────────
// v1.6.81：支持分页（skip/limit）与关键词搜索（kw）—— 一次只拉一页，避免全库一次性读超 3 秒被客户端掐断
function kbList(scope, opts) {
  opts = opts || {};
  const data = { scopeGroup: 'kb', action: 'list', scope: scope || 'global' };
  if (opts.skip) data.skip = opts.skip;
  if (opts.limit) data.limit = opts.limit;
  if (opts.kw) data.kw = opts.kw;
  return callFunction('aiConfig', data);
}
function kbAdd(scope, item) {
  const data = { scopeGroup: 'kb', action: 'add', scope: scope || 'global', title: item.title, content: item.content, tags: item.tags || [] };
  if (item.visibleRoles !== undefined) data.visibleRoles = item.visibleRoles;   // v1.6.18 可见范围
  return callFunction('aiConfig', data);
}
function kbUpdate(id, patch) {
  const data = { scopeGroup: 'kb', action: 'update', id: id, title: patch.title, content: patch.content, tags: patch.tags };
  if (patch.visibleRoles !== undefined) data.visibleRoles = patch.visibleRoles;   // v1.6.18 可见范围
  return callFunction('aiConfig', data);
}
function kbAddMany(scope, items) {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'addMany', scope: scope || 'global', items: items || [] });
}
// 文件 → 知识条目（云函数解析 + 拆条）
function kbParseFile(fileID, name) {
  return callFunction('aiChat', { action: 'parseFileToItems', fileID: fileID, name: name });
}
function kbRemove(id) { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'remove', id: id }); }
// v1.6.112：批量按 id 删（一次 ≤50 条）；按关键词整批清理（如某个文件上传产生的旧条目）
function kbRemoveMany(ids, opts) {
  // v1.6.118：首次（不带 taskId）= 建删除任务立刻返回 taskId；带 taskId = 推进一片
  opts = opts || {};
  const data = { scopeGroup: 'kb', action: 'removeMany' };
  if (opts.taskId) data.taskId = opts.taskId;
  else data.ids = ids || [];
  return callFunction('aiConfig', data);
}
function kbRemoveByKeyword(scope, kw, opts) {
  opts = opts || {};
  const data = { scopeGroup: 'kb', action: 'removeByKeyword' };
  // v1.6.116：不带 taskId = 首次只建任务（不删任何条目，必在 3 秒内返回）；带 taskId = 推进该任务
  if (opts.taskId) data.taskId = opts.taskId;
  else { data.scope = scope || 'global'; data.kw = String(kw || ''); }
  return callFunction('aiConfig', data);
}
// v1.6.115：批量清理「查进度」（只读任务文档，毫秒级）
// v1.6.119：opts.push=true 时顺带推进一小片（云端 ≤2.2 秒 / 40 条）—— 不依赖定时触发器也能删
function kbCleanPoll(taskId, opts) {
  const data = { scopeGroup: 'kb', action: 'kbCleanPoll', taskId: taskId };
  if (opts && opts.push) data.push = 1;
  return callFunction('aiConfig', data);
}
// v1.6.117：停止批量清理（把任务标 canceled，定时器下一片不再删；已删的不可恢复）
function kbCleanStop(taskId) {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'kbCleanStop', taskId: taskId });
}
function kbCount() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'count' }); }
// v1.6.17：知识库批量导入后台任务（先上传后后台解析，不截断 80 条）
function kbImportStart(fileID, name, scope, mode, opts) {
  // v1.6.21：mode='ai' = 交给模型学习拆条；默认 'parse' 直接解析
  // v1.6.102：scope 可传 'kbbase'（小程序知识库）；opts.unitsHash = 内容指纹（同一份内容再传可续跑而不是重头来）
  const data = { action: 'kbImportStart', fileID: fileID, name: name, scope: scope || 'global' };
  if (mode === 'ai') data.mode = 'ai';
  if (opts && opts.unitsHash) data.unitsHash = String(opts.unitsHash);
  return callFunction('aiChat', data);
}
// v1.6.102：小程序商品库 → 小程序知识库（增量同步：新品新增、改参数更新、没变跳过）
// v1.6.113：★ 改为「后台任务」—— 只返回 taskId（3 秒内必达）；进度用 kbImportPoll 轮询。
//   原来一个调用里同步 45s → 客户端 3 秒硬上限必超时。
function kbSyncProducts(opts) {
  opts = opts || {};
  const data = { action: 'kbSyncProducts' };
  if (opts.force) data.force = true;
  return callFunction('aiChat', data);
}
function kbSyncProductsPoll(taskId) {
  return callFunction('aiChat', { action: 'kbImportPoll', taskId: taskId });
}
// v1.6.126：知识库上传记录 —— 列出本人的 kbImport 任务（含已完成/未学完/失败）
function kbImportList(scope, opts) {
  opts = opts || {};
  const data = { action: 'kbImportList' };
  if (scope) data.scope = scope;
  if (opts.limit) data.limit = opts.limit;
  return callFunction('aiChat', data);
}
function kbImportPoll(taskId) {
  return callFunction('aiChat', { action: 'kbImportPoll', taskId: taskId });
}
// v1.6.31：暂停 / 继续 / 取消后台导入（AI 学习）任务
function kbImportPause(taskId) { return callFunction('aiChat', { action: 'kbImportPause', taskId: taskId }); }
function kbImportResume(taskId, opts) {
  // v1.6.125：opts.fill=true → 对已完成的任务「补学缺失」（从头扫，已存在的跳过）
  const data = { action: 'kbImportResume', taskId: taskId };
  if (opts && opts.fill) data.fill = true;
  return callFunction('aiChat', data);
}
function kbImportCancel(taskId) { return callFunction('aiChat', { action: 'kbImportCancel', taskId: taskId }); }
// v1.6.16：公司知识库上传开关（仅超管可设）；不传 set 为读取
function kbSwitch(set) {
  const data = { scopeGroup: 'kb', action: 'kbSwitch' };
  if (set !== undefined) data.set = !!set;
  return callFunction('aiConfig', data);
}

// ── 用量 ────────────────────────────────────────────────────
function quotaCheck() { return callFunction('aiConfig', { scopeGroup: 'quota', action: 'check' }); }
// v1.6.92：反馈统计（超管查看点赞/差评）
function feedbackStats() { return callFunction('aiConfig', { scopeGroup: 'quota', action: 'feedbackStats' }); }
// v1.6.141 / v1.8.48：回答反馈（赞 / 踩 / 改写）—— 落 config/aiFeedback + aiFeedbackCase（含任务快照与负反馈归因）
function feedback(d) {
  d = d || {};
  return callFunction('aiConfig', {
    scopeGroup: 'quota', action: 'feedback',
    msgId: d.msgId || '', value: d.value === 'down' ? 'down' : 'up', model: d.model || '',
    taskId: d.taskId || '', kind: d.kind || 'rate', comment: d.comment || '', question: d.question || ''
  });
}
// v1.6.141：模型表现统计（超管）—— 按天分模型：成功 / 失败 / 平均耗时
function modelStats() { return callFunction('aiConfig', { scopeGroup: 'quota', action: 'stats' }); }

// ── v1.8.48：成长中心（反馈归因 / 失败案例 / 评测回归 / 冲突复审）──
function growth(action, extra) {
  return callFunction('aiConfig', Object.assign({ scopeGroup: 'growth', action: action }, extra || {}));
}
function feedbackCases(opts) { return growth('feedbackCases', opts); }
function feedbackCaseDecide(id, decision, idx) { return growth('feedbackCaseDecide', { id: id, decision: decision, idx: idx }); }
function failureCases() { return growth('failureCases'); }
function failureStats() { return growth('failureStats'); }
function evalCaseList() { return growth('evalCaseList'); }
function evalCaseAdd(d) { return growth('evalCaseAdd', d); }
function evalCaseUpdate(d) { return growth('evalCaseUpdate', d); }
function evalCaseRemove(id) { return growth('evalCaseRemove', { id: id }); }
function evalRun(opts) { return growth('evalRun', opts); }
function evalBind(d) { return growth('evalBind', d); }
function evalCollect(opts) { return growth('evalCollect', opts); }
function evalStats() { return growth('evalStats'); }
function conflictReview(opts) { return growth('conflictReview', opts); }
function conflictResolve(d) { return growth('conflictResolve', d); }

// ── v1.6.135：AI 配单规则库 / 记忆库（云端 aiRules，每次问答注入） ──
function rulesList(scope) { return callFunction('aiConfig', { scopeGroup: 'rules', action: 'list', scope: scope || '' }); }
function rulesAdd(d) {
  return callFunction('aiConfig', { scopeGroup: 'rules', action: 'add', scope: d.scope || 'global', title: d.title, content: d.content, category: d.category || '其他', priority: d.priority == null ? 50 : d.priority });
}
function rulesUpdate(d) {
  return callFunction('aiConfig', { scopeGroup: 'rules', action: 'update', id: d.id, title: d.title, content: d.content, category: d.category, priority: d.priority, enabled: d.enabled });
}
function rulesRemove(id) { return callFunction('aiConfig', { scopeGroup: 'rules', action: 'remove', id: id }); }
function rulesToggle(id, enabled) { return callFunction('aiConfig', { scopeGroup: 'rules', action: 'toggle', id: id, enabled: !!enabled }); }
function rulesSeed() { return callFunction('aiConfig', { scopeGroup: 'rules', action: 'seed' }); }
// v1.8.1/v1.8.7：把清单里「点备选完成替换」的完整上下文交给云端理解意图 → 生成待确认候选
//   不传 scope / companyId / 身份：权限由云函数按 openid 反查；候选须经人工确认才写知识库
function trainSample(d) {
  d = d || {};
  return callFunction('aiConfig', {
    scopeGroup: 'kb', action: 'learnFromSwap',
    question: d.question || '',
    from: d.from || {}, to: d.to || {},
    fromModel: d.fromModel || '', toModel: d.toModel || '',
    altReason: d.altReason || '',
    context: d.context || [],
    msgId: d.msgId || ''
  });
}
// v1.8.7：人工确认 / 忽略待确认的知识沉淀候选（确认后才真正写对应权限知识库）
function confirmLearn(id, approve) {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'confirmLearn', id: id || '', approve: !!approve });
}
// v1.8.10/v1.8.11：直接口述偏好/规则 → 候选推送给目标库管理员审（普通用户也可触发，确认后才写知识库）
function proposeRule(d) {
  d = d || {};
  return callFunction('aiConfig', {
    scopeGroup: 'kb', action: 'proposeRule',
    question: d.question || '', principle: d.principle || '', scopeHint: d.scopeHint || ''
  });
}
// v1.8.11：管理员知识沉淀角标计数（平台库归超管、公司库归本公司管理员）
// v1.8.14：提交人聊天卡刷新「知识沉淀候选」状态（已采用写入 / 已丢弃）
function kbPendingStatus(ids) {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'kbPendingStatus', ids: ids || [] });
}
function kbPendingCount() {
  return callFunction('aiConfig', { scopeGroup: 'kb', action: 'kbPendingCount' });
}
// v1.8.11：待审堆叠卡列表 / 历史审阅记录（所有记录云端永久留存）
function kbPendingList(d) {
  d = d || {};
  return callFunction('aiConfig', {
    scopeGroup: 'kb', action: 'kbPendingList',
    scope: d.scope || 'global', mode: d.mode || 'pending',
    skip: Number(d.skip) || 0, limit: Number(d.limit) || 30
  });
}
// v1.8.23：★ 自动学习管理（超管）—— 查看/删除 AI 自己学到的同义叫法 + 学习日志
function synList() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'synList' }); }
function synAdd(term, group) { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'synAdd', term: term || '', group: group || [] }); }
function synRemove(id) { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'synRemove', id: id || '' }); }
function learnLog() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'learnLog' }); }
// v1.8.43：长期记忆体管理（超管）—— AI 自动判断的长期记忆候选：采用 / 丢弃
// v1.8.49：透传 mine / openid / status，超管在「我的记忆」看自己的，不会误读全平台记忆
function memLongList(opts) {
  opts = opts || {};
  return callFunction('aiConfig', Object.assign({ scopeGroup: 'kb', action: 'memLongList' }, opts));
}
function memLongDecide(id, approve) { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'memLongDecide', id: id, approve: approve !== false }); }
function autoLearnSwitch(set) {
  var d = { scopeGroup: 'kb', action: 'autoLearnSwitch' };
  if (set !== undefined) d.set = !!set;
  return callFunction('aiConfig', d);
}
// v1.8.130：干净基线（仅超管）—— 状态 / 开关 / 备份清空 / 导入 WorkBuddy 知识技能包
function cleanBaseStatus() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'cleanBaseStatus' }); }
function cleanBaseSet(set) { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'cleanBaseSet', set: !!set }); }
function cleanBaseWipe() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'cleanBaseWipe', confirm: '清空全部知识规则' }); }
function cleanBaseImport() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'cleanBaseImport' }); }
// v1.8.132：动态价库（仅超管）—— 当日铜/铅价查看 / 手工设定 / 刷新
function livePriceStatus() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'livePriceStatus' }); }
function livePriceSet(d) { d = d || {}; return callFunction('aiConfig', { scopeGroup: 'kb', action: 'livePriceSet', copper: d.copper, lead: d.lead, clear: !!d.clear }); }
function livePriceRefresh() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'livePriceRefresh' }); }
// v1.8.135：上传原版报价表（小程序端先解析成 JSON 上传云存储，云端校验并落库）+ 手动同步网线/电池商品
function livePriceImport(d) { d = d || {}; return callFunction('aiConfig', { scopeGroup: 'kb', action: 'livePriceImport', kind: d.kind, fileID: d.fileID, name: d.name || '' }); }
function livePriceSyncProducts() { return callFunction('aiConfig', { scopeGroup: 'kb', action: 'livePriceSyncProducts' }); }
// v1.6.137：批量上传规则表格（items: [{category,priority,title,content,enabled}]；mode: skip 同名跳过 / overwrite 同名覆盖）
function rulesBatch(d) {
  d = d || {};
  return callFunction('aiConfig', { scopeGroup: 'rules', action: 'batch', scope: d.scope || 'global', mode: d.mode === 'overwrite' ? 'overwrite' : 'skip', items: d.items || [] });
}

// ── v1.6.158：产品关联 / 必配关系（云端 aiRelations，超管维护） ──
// v1.8.15：技能库（skills）—— 仅超管可编辑；按身份开放可见/可调用
function skillsList() { return callFunction('aiConfig', { scopeGroup: 'skills', action: 'list' }); }
function skillCanCall(id) { return callFunction('aiConfig', { scopeGroup: 'skills', action: 'canCall', id: id }); }
function skillAdd(d) {
  return callFunction('aiConfig', { scopeGroup: 'skills', action: 'add', name: d.name || '', desc: d.desc || '', content: d.content || '', tags: d.tags || [], visibleRoles: d.visibleRoles || [], callableRoles: d.callableRoles || [], enabled: d.enabled !== false });
}
function skillUpdate(d) {
  return callFunction('aiConfig', { scopeGroup: 'skills', action: 'update', id: d.id, name: d.name, desc: d.desc, content: d.content, tags: d.tags, visibleRoles: d.visibleRoles, callableRoles: d.callableRoles, enabled: d.enabled });
}
function skillRemove(id) { return callFunction('aiConfig', { scopeGroup: 'skills', action: 'remove', id: id }); }
// v1.8.16：技能库批量导入（表格/粘贴）
function skillsBatch(d) { return callFunction('aiConfig', { scopeGroup: 'skills', action: 'batch', mode: d.mode || 'skip', items: d.items || [] }); }
function skillToggle(id, enabled) { return callFunction('aiConfig', { scopeGroup: 'skills', action: 'toggle', id: id, enabled: !!enabled }); }
// v1.8.43：设/取消默认技能（仅超管）—— 设置后用户每次配单默认调用该技能
function skillSetDefault(id, on) { return callFunction('aiConfig', { scopeGroup: 'skills', action: 'setDefault', id: id, on: on !== false }); }
function relationsList() { return callFunction('aiConfig', { scopeGroup: 'relations', action: 'list' }); }
function relationsAdd(d) {
  d = d || {};
  return callFunction('aiConfig', {
    scopeGroup: 'relations', action: 'add',
    name: d.name || '', parentType: d.parentType || 'model', parent: d.parent || '',
    required: Array.isArray(d.required) ? d.required : [], enabled: d.enabled !== false
  });
}
function relationsUpdate(d) {
  d = d || {};
  return callFunction('aiConfig', {
    scopeGroup: 'relations', action: 'update', id: d.id,
    name: d.name || '', parentType: d.parentType || 'model', parent: d.parent || '',
    required: Array.isArray(d.required) ? d.required : [], enabled: d.enabled !== false
  });
}
function relationsRemove(id) { return callFunction('aiConfig', { scopeGroup: 'relations', action: 'remove', id: id }); }
function relationsToggle(id, enabled) { return callFunction('aiConfig', { scopeGroup: 'relations', action: 'toggle', id: id, enabled: !!enabled }); }

// ── 对话：提交 + 轮询 ───────────────────────────────────────
function submitTask(payload) {
  return callFunction('aiChat', Object.assign({ action: 'submit', useMode: getUseMode() }, payload));
}
function pollTask(taskId) {
  return callFunction('aiChat', { action: 'poll', taskId: taskId });
}
// v1.8.17：历史配单云端同步（换设备可见；每用户最多 30 条）
function histList(limit) { return callFunction('aiChat', { action: 'histList', limit: limit || 30 }); }
function histPush(list) { return callFunction('aiChat', { action: 'histPush', list: list || [] }); }
// v1.8.39：按会话 id 删云端历史（删单条/按时间清理后用，替代整份覆盖推送）
function histDelete(ids) { return callFunction('aiChat', { action: 'histDelete', ids: (Array.isArray(ids) ? ids : [ids]).filter(Boolean) }); }
// v1.6.139：云端任务心跳停了（实例被 60s 回收）→ 叫醒新实例续跑；旧实例还在跑时云端返回 alive，不会重复调模型
function resumeTask(taskId) {
  return callFunction('aiChat', { action: 'resume', taskId: taskId });
}
// v1.8.14：客户端直接拉起一次 chatRun（云端 await runTask 跑到底）—— poll 看门狗回 needRun 时前端自己补发，不靠服务端自调用
function chatRunTask(taskId) {
  return callFunction('aiChat', { action: 'chatRun', taskId: taskId });
}
// 轮询直到 done/error；onTick(status) 回调
// v1.6.105：★ 修复「处理超时」误杀正在生成的回答：
//   - 不再按固定总时长 70s 判超时；只要云端任务还在推进（步骤/草稿/心跳变化）就一直等；
//   - 停止推进（静默）超过 150s 才判「处理超时」；轮询请求连续失败 90s 才收手；最长 10 分钟兜底；
//   - 云端定时器（taskResume）会在任务卡死时自动续跑，前端等到的就是最终结果。
// v1.8.155：小程序退到后台时暂停任务轮询（回前台自动继续）——
//   后台期间没人看思考过程，继续每几秒 poll 一次纯属烧调用次数。
let _appHidden = false;
let _appVisHook = false;
function _ensureAppVisHook() {
  if (_appVisHook) return;
  _appVisHook = true;
  try {
    if (typeof wx !== 'undefined' && wx.onAppHide) wx.onAppHide(function () { _appHidden = true; });
    if (typeof wx !== 'undefined' && wx.onAppShow) wx.onAppShow(function () { _appHidden = false; });
  } catch (e) { /* 非小程序环境（守门夹具）忽略 */ }
}
function _isAppHidden() { return _appHidden; }

function waitTask(taskId, opts) {
  opts = opts || {};
  // v1.8.155：阶梯轮询再放宽 —— 前 4s 用 700ms 保「开始思考」即时感；4~12s 1.5s；12~30s 2.2s；30~60s 3s；60s 后 3.5s。
  //   （v1.8.13 是 0~8s 800ms / 8~30s 1500ms / 30s 后 3000ms；7 天里 aiChat 仍有 1200 次 poll）
  //   调用方显式传了 interval 则保持固定间隔（兼容旧调用）。
  const baseInterval = opts.interval || 0;
  const intervalAt = function (elapsed) {
    if (baseInterval) return baseInterval;
    if (elapsed < 4000) return 700;
    if (elapsed < 12000) return 1500;
    if (elapsed < 30000) return 2200;
    if (elapsed < 60000) return 3000;
    return 3500;
  };
  const idleTimeout = opts.idleTimeout || 330000;   // v1.6.144：300s 预算下模型可能 2 分钟没动静，等 150s 会误判超时 → 放到 330s
  const failTimeout = opts.failTimeout || 90000;    // 轮询本身连续失败的最长等待
  const maxTotal = opts.maxTotal || 960000;         // 兜底最长等待（v1.6.144：300s×2 次 + 余量）
  _ensureAppVisHook();
  const startedAt = Date.now();
  // v1.8.155：后台隐藏期间不计入等待/超时（否则退后台一分钟回来就被判「处理超时」）
  let hiddenAcc = 0;
  let hiddenAt = 0;
  const noteVisible = function () {
    if (_isAppHidden()) { if (!hiddenAt) hiddenAt = Date.now(); }
    else if (hiddenAt) { hiddenAcc += Date.now() - hiddenAt; hiddenAt = 0; }
  };
  const effNow = function () { return Date.now() - hiddenAcc - (hiddenAt ? (Date.now() - hiddenAt) : 0); };
  let lastActive = Date.now();
  let lastSig = '';
  let lastFail = 0;
  let lastKick = 0;
  return new Promise(function (resolve) {
    let stopped = false;
    let missingStreak = 0;   // v1.8.73：poll 连续 missing 计数（防一次偶发读失败误杀任务）
    // v1.6.91：stop() 要能真正停掉等待（之前只置标志，Promise 永远悬着 → 「停止生成」按钮无效）
    const stop = function () { stopped = true; try { resolve({ success: false, status: 'stopped' }); } catch (e) {} };
    const tick = async function () {
      noteVisible();
      if (stopped) return;
      // v1.8.155：退到后台 → 不 poll，每秒轻量检查一次是否回到前台（零网络请求）
      if (_isAppHidden()) { setTimeout(tick, 1000); return; }
      try {
        const r = await pollTask(taskId);
        lastFail = 0;
        if (opts.onTick) { try { opts.onTick(r); } catch (e) {} }
        if (r && (r.status === 'done' || r.status === 'error')) { resolve(r); return; }
        // v1.8.73：云端读库失败一次（status:'retry'）→ 下一轮再 poll（不判任务不存在、不打断）
        if (r && r.status === 'retry') { setTimeout(tick, 600); return; }
        // v1.8.14：云端 poll 发现任务还在 running 但没人跑（租约过期/心跳停）→ needRun 置位，前端直接以自己身份拉一次 chatRun
        if (r && r.needRun && (Date.now() - lastKick) > 7000) {
          lastKick = Date.now();
          try {
            Promise.resolve(chatRunTask(taskId)).catch(function (eCR) {
              try { console.warn('[waitTask] chatRun 异常:', (eCR && eCR.message) || eCR); } catch (e2) {}
            });
          } catch (eCR2) {}
        }
        // v1.8.73：missing 不立刻判死 —— 第一次 missing 可能是读库抖动/集合切换，隔 800ms 再看一次；
        //   连续 3 次都 missing 才认定「任务真的没了」。原来收到一次 missing 直接把正在跑的任务掐掉。
        if (r && r.status === 'missing') {
          if (missingStreak >= 3) { resolve({ success: false, status: 'error', error: '任务不存在（可能已过期），请重试' }); return; }
          missingStreak++;
          setTimeout(tick, 800);
          return;
        } else { missingStreak = 0; }
        // v1.6.139：心跳超过 11s 没动（正常每 3s 一次）→ 云端实例多半被 60s 上限回收了，
        //   立刻叫醒新实例续跑（7s 内最多一次）；旧实例其实还活着时云端返回 alive，不会重复跑。
        const nowMs = Date.now();
        const beat = Number((r && r.lastBeat) || 0);
        const born = Number((r && r.createdAt) || 0);
        // v1.6.151：不再有板块自动流水线（autoBlocks 恒空）；只按心跳判断实例是否被回收
        if (r && r.status === 'running' && (nowMs - lastKick) > 7000) {
          const stale = beat ? (nowMs - beat > 11000) : (born && (nowMs - born) > 6000);
          if (stale) {
            lastKick = nowMs;
            // v1.6.145：resume 失败（网络/云端异常）不吞掉 → 打印 + 下一轮（7s）再补发，
            //   否则心跳停了任务就永远没人续跑（前端只能等到「处理超时」）。
            try {
              Promise.resolve(resumeTask(taskId)).then(function (rr) {
                if (rr && rr.success === false) { lastKick = 0; try { console.warn('[waitTask] resume 失败:', rr.errMsg || rr); } catch (e) {} }
              }).catch(function (eRr) { lastKick = 0; try { console.warn('[waitTask] resume 异常:', (eRr && eRr.message) || eRr); } catch (e2) {} });
            } catch (eK) { lastKick = 0; }
          }
        }
        const steps = (r && Array.isArray(r.steps)) ? r.steps.length : 0;
        const sig = [r && r.status, steps, (r && r.phase) || '', ((r && r.replyDraft) || '').length, ((r && r.thinkingDraft) || '').length, (r && r.lastBeat) || 0].join('|');
        if (sig !== lastSig) { lastSig = sig; lastActive = effNow(); }
        // 云端心跳（lastBeat）：60 秒内还在写 = 任务活着（v1.6.145：20s→60s，避免续跑刚启动、准备阶段暂无写入时被误判）
        else if (r && r.lastBeat && (Date.now() - Number(r.lastBeat)) < 60000) { lastActive = effNow(); }
        if (effNow() - lastActive > idleTimeout) { resolve({ success: false, status: 'error', error: '处理超时（云端长时间没有进展），请稍后重试或重新提问' }); return; }
        if (effNow() - startedAt > maxTotal) { resolve({ success: false, status: 'error', error: '处理超时，请稍后重试' }); return; }
      } catch (e) {
        if (!lastFail) lastFail = effNow();
        if (effNow() - lastFail > failTimeout) { resolve({ success: false, status: 'error', error: (e && e.message) || '查询超时，请重试' }); return; }
      }
      if (stopped) return;
      setTimeout(tick, intervalAt(effNow() - startedAt));
    };
    tick();
    if (opts.signal && typeof opts.signal === 'object') opts.signal.stop = stop;
  });
}

// ── 文件解析（前端做不了 PDF/XLSX 的，统一交给这里做粗解析 → 纯文本）──
// 用 wx.chooseMessageFile / chooseMedia 拿到的 tempFilePath，读成 base64 再按扩展名提取文本
// 说明：小程序端无 zlib，xlsx/docx 走简单方式：直接把原始字节交给前端库？—— 为控制包体，
//       大文件（PDF/XLSX）用「上传云存储 → 云函数处理」？云函数 60s 足够；这里用云存储上传 + 云函数解析。
// 简化：前端只解析纯文本类（txt/csv/md/json），其余文件走云存储 fileID 交给云函数。
function isPlainTextFile(name) {
  return /\.(txt|csv|md|json|log)$/i.test(String(name || ''));
}

module.exports = {
  getUseMode, setUseMode,
  getModels, saveMine, deleteMine, savePlatform, togglePlatformOpen, saveCompany, deleteCompanyModel, testModel, getBalance, maskKey, getEmbed, saveEmbed, testEmbed, embedDiag, reembedAll, reembedPoll,
  kbList, kbAdd, kbAddMany, kbParseFile, kbUpdate, kbRemove, kbCount, kbSwitch, kbImportStart, kbImportPoll, kbImportPause, kbImportResume, kbImportCancel, kbImportList, kbSyncProducts, kbSyncProductsPoll, kbRemoveMany, kbRemoveByKeyword, kbCleanPoll, kbCleanStop,
  quotaCheck, feedbackStats, feedback, modelStats,
  growth, feedbackCases, feedbackCaseDecide, failureCases, failureStats,
  evalCaseList, evalCaseAdd, evalCaseUpdate, evalCaseRemove, evalRun, evalBind, evalCollect, evalStats,
  conflictReview, conflictResolve,
  rulesList, rulesAdd, rulesUpdate, rulesRemove, rulesToggle, rulesSeed, rulesBatch, trainSample, confirmLearn, proposeRule, kbPendingStatus, skillsList, skillCanCall, skillAdd, skillUpdate, skillRemove, skillToggle, skillSetDefault, skillsBatch, kbPendingCount, kbPendingList, synList, synAdd, synRemove, learnLog, autoLearnSwitch, memLongList, memLongDecide, cleanBaseStatus, cleanBaseSet, cleanBaseWipe, cleanBaseImport, livePriceStatus, livePriceSet, livePriceRefresh, livePriceImport, livePriceSyncProducts,
  relationsList, relationsAdd, relationsUpdate, relationsRemove, relationsToggle,
  submitTask, pollTask, histList, histPush, histDelete, resumeTask, chatRunTask, waitTask,
  isPlainTextFile
};
