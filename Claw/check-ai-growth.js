// v1.8.48 AI 成长闭环守门
// 判据：① 成长纯函数双份一致 + 运行期用例（归因/冲突/记忆/评测）；② 反馈→案例→归因闭环；
//      ③ 评测集与离线回归；④ 知识冲突与时效治理；⑤ 记忆深化与用户自查；
//      ⑥ 技能状态与执行指标 + 工具策略；⑦ 租户隔离；⑧ 前端成长中心与版本号。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const chat = read('cloudfunctions/aiChat/index.js');
const cfg = read('cloudfunctions/aiConfig/index.js');
const growthChat = read('cloudfunctions/aiChat/_growth.js');
const growthCfg = read('cloudfunctions/aiConfig/_growth.js');
const mem = read('cloudfunctions/aiChat/_memory.js');
const skillrun = read('cloudfunctions/aiChat/_skillrun.js');
const relChat = read('cloudfunctions/aiChat/_relations.js');
const relCfg = read('cloudfunctions/aiConfig/_relations.js');
const svc = read('miniprogram/services/ai.js');
const ta = read('miniprogram/components/tab-ai/tab-ai.js');
const resultJs = read('miniprogram/pages/ai/result.js');
const appJson = read('miniprogram/app.json');
const setJs = read('miniprogram/pages/settings/settings.js');
const setWxml = read('miniprogram/pages/settings/settings.wxml');
const grJs = read('miniprogram/pages/admin/growth/growth.js');
const grWxml = read('miniprogram/pages/admin/growth/growth.wxml');
const grWxss = read('miniprogram/pages/admin/growth/growth.wxss');
const ver = read('miniprogram/utils/version.js');

let bad = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) bad++; };

// ── 1. 成长纯函数 ──
ok(growthChat === growthCfg && /function simpleHash/.test(growthCfg) && /module\.exports/.test(growthCfg),
  'v1.8.48：_growth.js 双份一致（aiChat / aiConfig）');
ok(/function attributeFailure/.test(growthCfg) && /function detectConflicts/.test(growthCfg)
  && /function pickRelevantMemory/.test(growthCfg) && /function evalCheck/.test(growthCfg),
  'v1.8.48：纯函数覆盖归因 / 冲突 / 记忆相关性 / 评测校验');

// ── 2. 反馈→案例→归因闭环（P0-1）──
ok(/if \(action === 'feedback'\)/.test(cfg) && /aiFeedbackCase/.test(cfg) && /GROWTH\.attributeFailure/.test(cfg)
  && /kind: 'feedbackAttributed'/.test(cfg), 'v1.8.48：反馈落 aiFeedbackCase，负反馈自动归因并写学习日志');
ok(/if \(action === 'feedbackCases'\)/.test(cfg) && /if \(action === 'feedbackCaseDecide'\)/.test(cfg)
  && /source: 'feedbackAttribution'/.test(cfg), 'v1.8.48：超管可查反馈案例、把归因转成待审沉淀');
ok(/taskId: String\(sub\.taskId \|\| ''\)/.test(ta) && /ai\.feedback\(\{ msgId: id, taskId: cur\.taskId/.test(ta)
  && /kind: 'regen'/.test(ta), 'v1.8.48：前端回答带 taskId，赞踩 / 改写意见均回流云端');
ok(/taskId: msg\.taskId \|\| ''/.test(ta) && /taskId: \(d && d\.taskId\) \|\| ''/.test(resultJs),
  'v1.8.48：编辑清单 → 结果页 → 重新生成全链路透传 taskId');
ok(/aiFailureCase/.test(chat) && /if \(action === 'failureCases' \|\| action === 'failureStats'\)/.test(cfg),
  'v1.8.48：失败任务写 aiFailureCase，超管可按错误类型复盘');

// ── 3. 评测集与离线回归（P0-2）──
ok(/async function handleGrowth/.test(cfg) && /if \(scope === 'growth'\) return await handleGrowth/.test(cfg),
  'v1.8.48：aiConfig 新增成长中心分组 handleGrowth');
ok(/evalCaseList|evalCaseAdd|evalCaseUpdate|evalCaseRemove/.test(cfg) && /evalRun|evalBind|evalCollect|evalStats/.test(cfg)
  && /GROWTH\.evalCheck/.test(cfg), 'v1.8.48：评测集 CRUD + 离线回归 / 客户端回放收卷 / 统计');
ok(/feedbackCases, feedbackCaseDecide/.test(svc) && /evalCaseList, evalCaseAdd/.test(svc) && /evalRun, evalBind, evalCollect, evalStats/.test(svc),
  'v1.8.48：前端 services/ai.js 暴露成长中心全部 API');

// ── 4. 知识冲突与时效治理（P0-3）──
ok(/where\(\{ kind: 'qtyLink', status: 'approved' \}\)/.test(chat.replace(/\s+/g, ' ')) === false
  && /kind: 'qtyLink', status: 'approved'/.test(chat) && /_.or\(ors\)/.test(chat),
  'v1.8.48：数量联动记忆只加载 approved，并按平台/公司/本人隔离');
ok(/GROWTH\.detectConflicts\(doc, _cRows, 'rule'\)/.test(cfg) && /conflicts: conflicts/.test(cfg),
  'v1.8.48：规则新增/编辑入库前检出冲突与重复随结果返回');
ok(/if \(action === 'conflictReview'\)/.test(cfg) && /if \(action === 'conflictResolve'\)/.test(cfg)
  && /useCount: _\.inc\(1\), lastUsedAt: Date\.now\(\)/.test(chat),
  'v1.8.48：知识/规则冲突复审 + 过期清单 + 命中计数');

// ── 5. 记忆体深化（P1-1）──
ok(/function consolidateShort/.test(mem) && /MEM\.consolidateShort/.test(chat)
  && /GROWTH\.isNegation\(msg\)/.test(chat) && /status: 'superseded'/.test(chat),
  'v1.8.48：短期记忆巩固 + 否定撤回旧长期记忆（superseded）');
ok(/GROWTH\.pickRelevantMemory\(query, out, 8\)/.test(chat) && /extractShortFacets\(String\(replyText/.test(chat),
  'v1.8.48：长期记忆按相关性召回，且分析本轮回复的画像');
ok(/if \(!isAdmin \|\| ev\.mine === true\) col = col\.where\(\{ _openid: String\(OPENID/.test(cfg)
  && /只能管理自己的记忆/.test(cfg), 'v1.8.48：普通用户可查改自己的长期记忆，超管可按人筛选');

// ── 6. 技能进化与工具策略（P1-2）──
ok(/function skillRunStateOf/.test(skillrun) && /aiSkillRuns/.test(chat) && /aiSkillMetrics/.test(chat)
  && /aiSkillCandidates/.test(chat) && /aiToolMetrics/.test(chat),
  'v1.8.48：结构化技能运行状态 + 技能/工具指标 + 成功轨迹技能候选');
ok(/pureConfirm/.test(skillrun) && /hasRewrite/.test(skillrun) && /state: _sRunState/.test(chat),
  'v1.8.48：确认门防误判（「好的，换个型号」不会跳过确认点）');
ok(/function effectiveToolWhitelist/.test(chat) && /agentToolsFor\(profile, catMap, await loadToolPolicy\(\)\)/.test(chat)
  && /if \(action === 'toolPolicyGet'\)/.test(cfg) && /if \(action === 'toolPolicySet'\)/.test(cfg),
  'v1.8.48：工具策略可配置（仅白名单内启停，无需改代码）');
ok(/if \(action === 'skillMetrics'\)/.test(cfg) && /if \(action === 'skillCandidates'\)/.test(cfg)
  && /if \(action === 'skillCandidateAdopt'\)/.test(cfg), 'v1.8.48：技能表现看板与轨迹候选采用');

// ── 7. 租户隔离（P2）──
ok(relChat === relCfg && /async function loadRelations\(db, colName, scope\)/.test(relChat) && /scope: 'personal'/.test(relChat),
  'v1.8.48：_relations.js 双份一致，支持 global/company/personal 隔离');
ok(/const _relScope = _relIsSuper \? 'global' : \(_relCoId \? 'company' : 'personal'\)/.test(chat)
  && /const w = _.and\(\[{ kind: 'qtyLink', status: 'approved' \}, _.or\(ors\)\]\)/.test(chat),
  'v1.8.48：自动建关联与数量联动记忆按身份隔离，不污染平台库');

// ── 8. 前端成长中心与版本 ──
ok(/"growth\/growth"/.test(appJson) && /openGrowth\(\)/.test(setJs) && !/bindtap="openGrowth"/.test(setWxml),
  'v1.8.48/1.8.134：app.json 仍注册 growth/growth，但设置页不再展示成长中心入口（改为内置基线与后台维护）');
ok(/gr-tab/.test(grWxml) && /loadFeedback/.test(grJs) && /runOfflineEval/.test(grJs) && /decideMemory/.test(grJs)
  && /var\(--radius-pill\)/.test(grWxss) && !/font-size:\s*18rpx/.test(grWxss),
  'v1.8.48：成长中心四件套齐备且符合 UI 规范');
ok(!/indexOf\(/.test(grWxml), 'v1.8.48：成长中心 WXML 不调用 JS 方法（indexOf 等）');
ok(/const FALLBACK = '1\.8\.(4[89]|5\d|[6-9]\d|\d{3,})'/.test(ver), 'v1.8.48~52：版本号展示 FALLBACK 已同步');

// ── 8b. v1.8.49：入口收敛与权限边界 ──
const setWxss = read('miniprogram/pages/settings/settings.wxss');
ok(/wx:if="\{\{isAdmin \|\| isCompanyAdminUser\}\}"[^>]*class="card set-card ai-kb-entry/.test(setWxml)
  && !/bindtap="openKbUpload"/.test(setWxml)
  && /wx:if="\{\{isAdmin\}\}"[^>]*bindtap="openKbMaintain"/.test(setWxml)
  && /wx:if="\{\{isAdmin \|\| isCompanyAdminUser\}\}"[^>]*bindtap="openKbManager"/.test(setWxml),
  'v1.8.49/1.8.134：设置页移除手动上传入口，保留「知识库维护」（仅超管）与「查看知识库条目」（超管/公司管理员）');
ok(!/bindtap="openGrowth"/.test(setWxml) && !/bindtap="openMyMemory"/.test(setWxml)
  && !/我的 AI 长期记忆/.test(setWxml),
  'v1.8.49/1.8.134：设置页不再展示 AI 成长中心与「我的 AI 长期记忆」入口（自动学习已关闭）');
ok(!/bindtap="openKbReview"/.test(setWxml) && !/bindtap="openRules"/.test(setWxml)
  && !/bindtap="openRelations"/.test(setWxml) && !/bindtap="openSkills"/.test(setWxml)
  && !/bindtap="openModelStats"/.test(setWxml),
  'v1.8.49：设置页不再平铺审阅/规则/关联/技能/模型表现入口');
ok(!/k: 'review', label: '沉淀审阅'/.test(grJs) && !/tab: 'review'/.test(grJs)
  && /goManage\(e\)/.test(grJs)
  && /pages\/admin\/rules\/rules/.test(grJs) && /pages\/admin\/relations\/relations/.test(grJs)
  && /pages\/admin\/skills\/skills/.test(grJs) && /pages\/admin\/model-stats\/model-stats/.test(grJs),
  'v1.8.155：成长中心停用「沉淀审阅」一级 tab（无待审业务，改为默认落冲突复审），知识治理跳转区保留');
ok(!/bindtap="decidePending"/.test(grWxml) && !/wx:elif="\{\{tab === 'review'/.test(grWxml)
  && /bindtap="goManage"/.test(grWxml)
  && /gr-gov-i/.test(grWxml) && /gr-gov-i/.test(grWxss) && /var\(--radius-pill\)/.test(grWxss)
  && !/font-size:\s*18rpx/.test(grWxss) && /kb-entry-card/.test(setWxss),
  'v1.8.155：成长中心移除沉淀审阅采用/丢弃卡片，知识治理跳转与卡片样式保留');
ok(/function memLongList\(opts\)/.test(read('miniprogram/services/ai.js'))
  && /Object\.assign\(\{ scopeGroup: 'kb', action: 'memLongList' \}, opts\)/.test(read('miniprogram/services/ai.js'))
  && /ai\.memLongList\(\{ mine: true \}\)/.test(grJs),
  'v1.8.49：长期记忆 mine 参数透传，超管「我的记忆」不误读全平台记忆');

// ── 8c. v1.8.51：搜索框 + 评测回归 UI 修复 + AI 自动增减知识板块 ──
const chat51 = read('cloudfunctions/aiChat/index.js');
const rv51 = read('cloudfunctions/aiChat/_revoke.js');
ok(/class="gr-search"/.test(grWxml) && /bindinput="onKw"/.test(grWxml) && /bindtap="clearKw"/.test(grWxml)
  && /applyKw\(extra\)/.test(grJs) && /function hitKw\(item, kw\)/.test(grJs) && /\.gr-search-in/.test(grWxss),
  'v1.8.51：成长中心新增全局搜索框，当前 tab 条目即时过滤');
ok(/\.gr-bar \{[^}]*flex-wrap: wrap/.test(grWxss) && /\.gr-bar-t \{[^}]*min-width: 0/.test(grWxss)
  && /\.gr-btn \{[^}]*flex-shrink: 0/.test(grWxss) && /\.gr-input \{[^}]*width: 100%/.test(grWxss),
  'v1.8.51：评测回归长文本与按钮不再互相遮挡');
ok(/const REVOKE = require\('\.\/_revoke'\)/.test(chat51)
  && /let _isRevokeAsk = false;/.test(chat51)
  && /const _revokeIntent = !_isSkillMode/.test(chat51)
  && /REVOKE\.applyRevoke\(db, _/.test(chat51)
  && /routeKind: 'revoke'/.test(chat51) && /function parseRevokeIntent/.test(rv51),
  'v1.8.51：AI 撤销意图独立路由并自动停用/撤回对应知识板块');
ok(/status: existing \? \(existing\.status === 'ignored' \? 'ignored' : 'approved'\) : 'approved'/.test(chat51)
  && /status: 'approved', why: it\.why/.test(chat51)
  && !/bindtap="decidePending"/.test(grWxml) && /aiKbPending/.test(read('cloudfunctions/aiConfig/index.js')),
  'v1.8.51/1.8.155：数量联动/长期记忆 AI 自动生效；沉淀审阅停用后不再有待审卡片（aiKbPending 仅留历史数据与兜底跳过）');

// ── 8d. v1.8.52：库存快照文档 ID 纠正 + 断点空 map 根治 ──
ok(/const ids = \['snapshot', 'stockSnapshot'\]/.test(chat)
  && /function _stockMapObj\(m\)/.test(chat)
  && /if \(d && Object\.keys\(mp\)\.length\)/.test(chat),
  'v1.8.52：loadStock 读正确的 erpStock/snapshot（兼容回退旧 ID），map 规范化为纯对象');
ok(/if \(!stockMap \|\| typeof stockMap !== 'object'\) return '';/.test(chat),
  'v1.8.52：stockHintOf 防御 stockMap 缺失/非对象，不再抛 TypeError');
ok(/_stockCkptOk = !!\(_stockCkpt && _stockCkpt\.map/.test(chat)
  && /const _stockPromise = _stockCkptOk \? Promise\.resolve\(_stockCkpt\) : loadStock\(\)/.test(chat),
  'v1.8.52：断点里 stock.map 无效（被云端丢空对象字段）时回退 loadStock 重建');
ok(!/stock: stock\b/.test(chat)
  && /stock: \{ updatedAt: stock\.updatedAt \|\| 0 \}/.test(chat),
  'v1.8.52：三处 ckpt 写入不再存整张库存 map（只存 updatedAt），避免空 map 被云端丢弃后形成坏结构');

// ── 9. 运行期自校验（纯函数）──
const G = require(path.join(ROOT, 'cloudfunctions/aiConfig/_growth.js'));
const M = require(path.join(ROOT, 'cloudfunctions/aiChat/_memory.js'));
const SR = require(path.join(ROOT, 'cloudfunctions/aiChat/_skillrun.js'));
const R = require(path.join(ROOT, 'cloudfunctions/aiChat/_relations.js'));

try {
  const at = G.attributeFailure({ comment: '表格和技能要求不符', skillsUsed: [{ mode: 'selected', name: '招投标专家' }], kbSources: [{ title: '规则' }], routeKind: 'quote' });
  ok(at.some(function (x) { return x.type === 'skill' && x.target === '招投标专家'; }), 'v1.8.48 运行期：负反馈归因定位到已注入技能');
  const cf = G.detectConflicts({ title: 'A', content: '必须配B' }, [{ title: 'A', content: '不要配B' }]);
  const dp = G.detectConflicts({ title: '酒店AP选型', content: '客房用面板AP，走廊用吸顶AP' }, [{ title: '酒店AP选型', content: '客房用面板AP，走廊用吸顶AP' }]);
  ok(cf.some(function (x) { return x.type === 'contradiction'; }) && dp.some(function (x) { return x.type === 'duplicate'; }),
    'v1.8.48 运行期：冲突检测同时识别口径相反与完全重复');
  const pm = G.pickRelevantMemory('酒店150间客房AP', [
    { text: '酒店150间客房', updatedAt: Date.now() }, { text: '显示器报价口径', updatedAt: Date.now() }
  ], 1);
  ok(pm.length === 1 && pm[0].text.indexOf('酒店') >= 0, 'v1.8.48 运行期：长期记忆按相关问题召回');
  const ev1 = G.evalCheck({ reply: 'ok', items: [{ name: '分光器', qty: 3 }, { name: '分光模块', qty: 2 }] }, { expectQuote: true, qtyLinks: [{ a: '分光器', b: '分光模块' }] });
  const ev2 = G.evalCheck({ reply: 'ok', items: [{ name: '分光器', qty: 3 }, { name: '分光模块', qty: 3 }] }, { expectQuote: true, qtyLinks: [{ a: '分光器', b: '分光模块' }] });
  ok(!ev1.pass && ev2.pass, 'v1.8.48 运行期：评测校验器检出数量联动不符，一致时通过');
  ok(G.isNegation('以后不用锐捷了') && typeof M.consolidateShort === 'function', 'v1.8.48 运行期：否定识别与短期巩固可用');
  const sk = { content: '阶段0 读取文件\n阶段0.5 页数确认门：推荐 60 页，请确认\n阶段一 写技术标' };
  const sg1 = SR.stageProgressOf(sk, [{ role: 'assistant', content: '阶段0.5 页数确认门：推荐 60 页' }], '好的，换个型号');
  const sg2 = SR.stageProgressOf(sk, [{ role: 'assistant', content: '阶段0.5 页数确认门：推荐 60 页' }], '确认，按这个页数开始');
  ok(sg1.atGate === true && sg2.label === '阶段一' && typeof SR.skillRunStateOf === 'function',
    'v1.8.48 运行期：确认门不被「好的，换个型号」误触，明确确认后进入下一阶段');
  const rn = R.normalizeRelation({ scope: 'personal', parent: '分光器', parentType: 'category', required: [{ role: '光模块', min: 1 }] });
  ok(rn && rn.scope === 'personal' && typeof R.loadRelations === 'function', 'v1.8.48 运行期：关联库支持 personal 私有范围');
  const RV = require(path.join(ROOT, 'cloudfunctions/aiChat/_revoke.js'));
  ok(RV.parseRevokeIntent('取消「以后都用锐捷」这条规则')
    && !RV.parseRevokeIntent('150间酒店5层配面板AP')
    && !RV.parseRevokeIntent('A 必须配 B'),
    'v1.8.51 运行期：撤销意图识别不误伤配单与规则录入');
  // v1.8.56：会话折叠
  ok(typeof M.buildSessionDigest === 'function' && M.FOLD_TRIGGER >= 8, 'v1.8.56 运行期：_memory 提供 buildSessionDigest');
  const _hist = [];
  for (let i = 0; i < 14; i++) _hist.push(i % 2 === 0 ? { role: 'user', content: '150间酒店 5层楼 锐捷 配AP' } : { role: 'assistant', content: '方案', items: [{ model: 'RG-APF1250', qty: 150, brand: '锐捷' }] });
  const _dig = M.buildSessionDigest(_hist);
  ok(_dig.summary && /RG-APF1250/.test(_dig.summary) && /酒店/.test(_dig.summary) && /锐捷/.test(_dig.summary),
    'v1.8.56 运行期：长会话较早轮次被折叠成摘要（型号/场景/品牌都在）');
  ok(!M.buildSessionDigest(_hist.slice(0, 4)).summary, 'v1.8.56 运行期：短会话不折叠（不增加噪音）');
  ok(/MEM\.buildSessionDigest\(history\)/.test(chat) && /ev\.history\.slice\(-30\)/.test(chat),
    'v1.8.56：buildPrompt 注入会话折叠摘要；submit 历史从 8 条放宽到 30 条');

  // v1.8.58：原文级折叠摘要（用户原话保留原句、按会话累积）
  ok(typeof M.foldHistory === 'function' && typeof M.mergeFold === 'function' && typeof M.formatFoldBlock === 'function',
    'v1.8.58 运行期：_memory 提供 foldHistory/mergeFold/formatFoldBlock');
  const _fv = M.foldHistory([
    { role: 'user', content: '150间酒店5层楼 全用锐捷 面板AP' },
    { role: 'assistant', content: '已配好方案。', items: [{ model: 'RG-APF1250', qty: 150 }] }
  ]);
  ok(_fv.length === 1 && _fv[0].text.indexOf('150间酒店5层楼 全用锐捷 面板AP') === 0 && /AI回/.test(_fv[0].text),
    'v1.8.58 运行期：foldHistory 保留用户原话原句（AI 回复并到同行）');
  const _fm = M.mergeFold(_fv, M.foldHistory([{ role: 'user', content: '把面板AP换成吸顶' }]));
  const _fb = M.formatFoldBlock(_fm);
  ok(_fm.length === 2 && _fb.indexOf('150间酒店5层楼') >= 0 && _fb.indexOf('把面板AP换成吸顶') >= 0,
    'v1.8.58 运行期：mergeFold 累积多轮原话，formatFoldBlock 输出可引用原文块');
  ok(/aiSessionFold/.test(chat) && /MEM\.foldHistory\(_early\)/.test(chat) && /foldBlock: _foldBlock/.test(chat)
    && /opts\.foldBlock/.test(chat) && /MEM\.formatFoldBlock\(_mergedFold\)/.test(chat),
    'v1.8.58：原文折叠块按会话累积（aiSessionFold）并注入 buildPrompt system');
} catch (eRt) {
  ok(false, 'v1.8.48 运行期用例异常：' + String((eRt && eRt.message) || eRt));
}

// ── 9. v1.8.56：角标 / 冲突复审选择 / 输入框 / 技能自动写入 / 工具中文名 ──
// v1.8.60 按用户决定：地址管理入口只在「我的公司」内（守门 R2 口径），
//   地址条数角标挂到公司页「📍 地址管理（公司共享）」行（addrCount）；「我的」页不再有该入口。
ok(/addrCount/.test(read('miniprogram/pages/company/company.js')) && /addrCount/.test(read('miniprogram/pages/company/company.wxml'))
  && /addr-count/.test(read('miniprogram/pages/company/company.wxml')) && /\.addr-count/.test(read('miniprogram/pages/company/company.wxss'))
  && !/addr-badge/.test(read('miniprogram/pages/company/company.wxml')),
  'v1.8.60/84：地址条数挂在「我的公司」地址管理行，v1.8.84 起改为灰色小字「N 条地址」（addr-count），不再用红色角标');
ok(!/goAddresses/.test(read('miniprogram/components/tab-mine/tab-mine.wxml')) && !/badgeAddresses/.test(read('miniprogram/components/tab-mine/tab-mine.js'))
  && !/myAddresses/.test(read('cloudfunctions/pendingCounts/index.js')) && !/myAddresses/.test(read('miniprogram/utils/todos.js')),
  'v1.8.60：撤销「我的」页「我的位置」入口与 pendingCounts.myAddresses（地址管理只在「我的公司」内）');
ok(/conflictRow/.test(cfg) && /op === 'keep'/.test(cfg) && /resolveConflict/.test(grWxml) && /data-op="keep"/.test(grWxml) && /data-op="disable"/.test(grWxml),
  'v1.8.56：冲突复审支持「停用 / 保留」二选一（a/b 双方并排）');
ok(/gr-field/.test(grWxml) && /\.gr-field/.test(grWxss) && /min-height: 88rpx/.test(grWxss),
  'v1.8.56：测评回归三条输入框加高（不再压住文字）');
ok(/async function autoWriteSkill/.test(chat) && /source: 'auto'/.test(chat) && /aiSkillCandidates/.test(chat),
  'v1.8.56：技能库自动写入（超管直写 aiSkills / 普通用户写 aiSkillCandidates + aiKbPending 待审）');
ok(/TOOL_LABELS/.test(cfg) && /labels: labels/.test(cfg) && /gr-tool-main/.test(grWxml),
  'v1.8.56：工具策略显示中文名 + 白话说明（英文名藏小字）');

// ── 10. v1.8.60：查漏补缺（技能候选去重 / 沉淀采用写技能库 / 停用过滤生效 / 折叠配对） ──
ok(/if \(dup\) \{[\s\S]{0,600}source: 'skillCandidate'/.test(chat),
  'v1.8.60：技能候选重复推送时仍补写 aiKbPending（原来 dup 直接 return 丢沉淀审阅）');
ok(/p\.source === 'skillCandidate'/.test(cfg) && /collection\('aiSkills'\)/.test(cfg) && /采用并写入技能库/.test(cfg),
  'v1.8.60：沉淀审阅采用技能候选 → 写进技能库 aiSkills（不是知识库 aiKnowledge）');
ok(/f,\s*where\._staleNe/.test(chat) || /where\._staleNe/.test(chat) ? /w2\.stale = _\.neq\(true\)/.test(chat) : false,
  'v1.8.60：知识检索过滤 stale ≠ true（冲突停用知识条目真正生效）');
ok(/_kbOpts\)/.test(chat) && /_staleNe: true/.test(chat), 'v1.8.60：知识检索三库 where 都带 stale 过滤');
ok(/if \(kind === 'kb' && \(op === 'disable' \|\| op === 'keep'\)\) await bumpKbVersion\(\)/.test(cfg) || /bumpKbVersion\(\)[\s\S]{0,120}conflictResolve/.test(cfg) || /if \(kind === 'kb' && \(op === 'disable' \|\| op === 'keep'\)\) try \{ await bumpKbVersion/.test(cfg) || /await bumpKbVersion\(\);[\s\S]{0,200}handled: ids\.length/.test(cfg),
  'v1.8.60：冲突停用/保留后 bump 知识库缓存版本（aiKbCache 不残留旧条目）');
ok(!/out\.push\(\{ role: 'assistant', content: String\(_lastA\.content/.test(chat),
  'v1.8.60：折叠区不再把上一轮 AI 答拼到本轮用户句尾（配对错位）');

// ── 10. v1.8.61：冲突复审「修改」→ 保存后自动重检（不冲突即消失）+ 停用/启用明确「哪条生效」──
ok(/if \(action === 'conflictResolve'\)/.test(cfg) && /touched\.push\(\{ id: ids\[i\], title: t, state: 'disabled' \}\)/.test(cfg) && /touched\.push\(\{ id: ids\[i\], title: t, state: 'kept' \}\)/.test(cfg) && /return \{ success: true, handled: ids\.length, kind: kind, touched: touched \}/.test(cfg),
  'v1.8.61：conflictResolve 返回被处理条目的 title + state（前端能说清「哪条生效了」）');
ok(/readTitle/.test(cfg) && /const touched = \[\];/.test(cfg),
  'v1.8.61：conflictResolve 先读标题再写状态，touched 逐条带出');
ok(/resolveConflict\(e\)/.test(grJs) && /const t = \(r\.touched && r\.touched\[0\] && r\.touched\[0\]\.title\)/.test(grJs) && /act \+ '：' \+ t/.test(grJs),
  'v1.8.61：操作完 toast 「已停用/已保留：标题」，明确作用在哪条');
ok(/openConflictEdit/.test(grJs) && /saveConflictEdit/.test(grJs) && /onCeInput/.test(grJs) && /closeConflictEdit/.test(grJs) && /ceOpen:\s*false/.test(grJs),
  'v1.8.61：冲突卡片支持「修改」弹层（打开/输入/保存/关闭）');
ok(/openConflictEdit/.test(grWxml) && /修改/.test(grWxml) && /gr-pick-btn edit/.test(grWxml) && /ceOpen/.test(grWxml) && /saveConflictEdit/.test(grWxml),
  'v1.8.61：冲突卡片每条（a/b）都有「修改」按钮 + 编辑弹层 WXML');
ok(/\.gr-mask/.test(grWxss) && /\.gr-sheet\b/.test(grWxss) && /\.gr-pick-btn\.edit/.test(grWxss) && /\.gr-ta\b/.test(grWxss),
  'v1.8.61：修改弹层与「修改」按钮样式齐全');
ok(/await this\.loadConflict\(\)/.test(grJs) && /已修改 · 该条不再冲突/.test(grJs),
  'v1.8.61：保存后自动重跑冲突检测，不冲突的条目不显示');
ok(/ai\.rulesUpdate\(\{ id: this\.data\.ceId, title: title, content: content \}\)/.test(grJs) && /ai\.kbUpdate\(this\.data\.ceId, \{ title: title, content: content \}\)/.test(grJs),
  'v1.8.61：规则走 rulesUpdate / 知识走 kbUpdate（按 kind 分流）');
ok(/const FALLBACK = '1\.8\.(6[1-9]|[7-9]\d|\d{3,})'/.test(ver), 'v1.8.61：版本号 FALLBACK 已升');

// ── 11. v1.8.62：复审后卡片/条目显示「已保留 / 已停用」标签 ──
ok(/const OP_TEXT = \{ keep: '已保留', disable: '已停用', touch: '已复审' \}/.test(cfg) && /op: opOf\(left\), opText: OP_TEXT\[opOf\(left\)\]/.test(cfg) && /op: opOf\(right\), opText: OP_TEXT\[opOf\(right\)\]/.test(cfg),
  'v1.8.62：conflictReview 给 a/b 带 conflictOp + opText（已保留/已停用/已复审）');
ok(/const stamp = function \(xid\)/.test(cfg) && /conflictOp: op, conflictAt: now, conflictBy: String\(OPENID \|\| ''\)/.test(cfg) && /d1\.enabled = false/.test(cfg) && /d2\.enabled = true/.test(cfg),
  'v1.8.62：conflictResolve 把复审结论（conflictOp/At/By）写进条目本身');
ok(/const recentAll = \[\]/.test(cfg) && /conflictAt/.test(cfg) && /recent: recent/.test(cfg) && /opText: OP_TEXT\[op\]/.test(cfg),
  'v1.8.62：conflictReview 返回 recent（近期已处理条目，带 op/opText/at）');
ok(/c\.a\.opText/.test(grWxml) && /c\.b\.opText/.test(grWxml) && /gr-op-tag/.test(grWxml) && /wx:if="\{\{!c\.a\.op\}\}"/.test(grWxml) && /wx:if="\{\{!c\.b\.op\}\}"/.test(grWxml),
  'v1.8.62：冲突卡片显示标签；已处理侧不再显示停用/保留按钮（防重复点）');
ok(/conflictRecentV\.length/.test(grWxml) && /gr-bar-sub/.test(grWxml) && /近期处理/.test(grWxml) && /gr-card-done/.test(grWxml),
  'v1.8.62：「近期处理」区列出已保留/已停用条目（带标签+时间）');
ok(/\.gr-op-tag/.test(grWxss) && /\.gr-op-keep/.test(grWxss) && /\.gr-op-off/.test(grWxss) && /\.gr-pick-kept/.test(grWxss) && /\.gr-pick-off/.test(grWxss),
  'v1.8.62：标签与已处理行样式（绿=已保留 / 红=已停用）');
ok(/conflictRecent: 'conflictRecentV'/.test(grJs) && /conflictRecent: recent/.test(grJs) && /timeText: fmtTime\(x\.at\)/.test(grJs),
  'v1.8.62：前端接 conflictReview.recent（带 key + 时间文本）');
ok(/const FALLBACK = '1\.8\.(6[2-9]|[7-9]\d|\d{3,})'/.test(ver), 'v1.8.62：版本号 FALLBACK 已升');

console.log('\n成长闭环守门汇总：失败 ' + bad + ' 条');
process.exitCode = bad ? 1 : 0;
