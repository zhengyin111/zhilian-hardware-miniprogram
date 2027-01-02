// v1.8.155 套餐减负守门（调用次数 / 读请求 / 客户端冗余请求）
// 判据：
//   ① 待办角标 sync 走 60s 缓存（不再 2s 节流）；「我的」页 login 30s 节流；登录态身份不变不强制刷 pendingCounts
//   ② 品牌/类别配置本地缓存 1 天（meta-cache），管理端保存后主动清；首页仅缓存未命中才打云函数
//   ③ 首页库存静默对齐 tick 10 分钟、兜底复读 30 分钟；弹窗配置按天（会话内）缓存
//   ④ ai.js waitTask 阶梯放宽 + 退后台暂停轮询（不计超时）；tab-ai 先 waitReady 再发 aiConfig 请求
//   ⑤ 榜单缓存/TTL 放宽；ERP 配置读取 10 分钟内存缓存（保存即失效）
//   ⑥ productPin 读对所有登录用户开放、写仍限管理员
//   ⑦ 知识沉淀审阅入口全面停用：设置页/知识库页/成长中心无入口、无轮询、无角标；
//      aiChat 数量联动不再写 aiKbPending；aiConfig「反馈归因→转待审」直接跳过
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let bad = 0;
function ok(cond, name) {
  if (cond) { console.log('  ✓ ' + name); }
  else { bad++; console.log('  ✗ ' + name); }
}

const app = read('miniprogram/app.js');
const todos = read('miniprogram/utils/todos.js');
const mine = read('miniprogram/components/tab-mine/tab-mine.js');
const idx = read('miniprogram/pages/index/index.js');
const meta = read('miniprogram/utils/meta-cache.js');
const prod = read('miniprogram/pages/admin/products/products.js');
const rank = read('miniprogram/services/rank.js');
const erp = read('miniprogram/services/erp.js');
const orderSvc = read('miniprogram/pages/order/services/order.js');
const aiSvc = read('miniprogram/services/ai.js');
const tabAi = read('miniprogram/components/tab-ai/tab-ai.js');
const setJs = read('miniprogram/pages/settings/settings.js');
const setWxml = read('miniprogram/pages/settings/settings.wxml');
const kbJs = read('miniprogram/pages/admin/kb/kb.js');
const kbWxml = read('miniprogram/pages/admin/kb/kb.wxml');
const grJs = read('miniprogram/pages/admin/growth/growth.js');
const grWxml = read('miniprogram/pages/admin/growth/growth.wxml');
const pin = read('cloudfunctions/productPin/index.js');
const chat = read('cloudfunctions/aiChat/index.js');
const cfg = read('cloudfunctions/aiConfig/index.js');
const ver = read('miniprogram/utils/version.js');

console.log('\n① 待办角标 / 登录态刷新缓存');
ok(/const STALE_MS = 60000/.test(todos) && /if \(at && now - at < STALE_MS\) return Promise\.resolve\(derive\(\)\)/.test(todos)
  && !/now - at < 2000/.test(todos),
  'todos.sync 默认走 60s 缓存（2s 节流不再冒充缓存）；force=true 仍立即拉');
ok(/_profileAt/.test(mine) && /\(_now - this\._profileAt\) > 30000/.test(mine)
  && !/todos\.sync\(true\)/.test(mine.slice(mine.indexOf('const __pageCfg'), mine.indexOf('const __pageCfg') + 6000)),
  '「我的」onShow 30s 节流 refreshProfile，不再每次切栏都打 login + pendingCounts');
ok(/const _sigBefore = _idSig\(\)/.test(app) && /const _sigAfter = _idSig\(\)/.test(app)
  && /todos\.sync\(_sigAfter !== _sigBefore\)/.test(app),
  'refreshProfile 仅身份指纹变化（含冷启动首次）才强制刷 pendingCounts');

console.log('\n② 品牌 / 类别配置本地缓存');
ok(/const DAY = 24 \* 60 \* 60 \* 1000/.test(meta) && /function get\(name\)/.test(meta) && /function put\(name, data\)/.test(meta)
  && /function clear\(name\)/.test(meta) && /module\.exports = \{ get, put, clear \}/.test(meta),
  'meta-cache 提供 get/put/clear（1 天有效）');
ok(/metaCache\.get\('brandMeta'\)[\s\S]{0,160}callFunction\('brandMeta'/.test(idx)
  && /metaCache\.put\('brandMeta', res\)/.test(idx)
  && /metaCache\.get\('categoryMeta'\)[\s\S]{0,160}callFunction\('categoryMeta'/.test(idx)
  && /metaCache\.put\('categoryMeta', out\)/.test(idx),
  '首页 brandMeta / categoryMeta 先读本地缓存，未命中才打云函数，成功才落缓存');
ok((prod.match(/metaCache\.clear\('brandMeta'\)/g) || []).length >= 3
  && (prod.match(/metaCache\.clear\('categoryMeta'\)/g) || []).length >= 2,
  '商品管理保存/删除品牌/类别后主动清缓存（品牌≥3 处、类别≥2 处）');
// 运行期：缓存命中 / 过期 / 清除
(function () {
  const store = {};
  global.wx = {
    getStorageSync: (k) => store[k],
    setStorageSync: (k, v) => { store[k] = v; },
    removeStorageSync: (k) => { delete store[k]; }
  };
  try {
    delete require.cache[require.resolve(path.join(ROOT, 'miniprogram/utils/meta-cache.js'))];
    const mc = require(path.join(ROOT, 'miniprogram/utils/meta-cache.js'));
    mc.put('brandMeta', { items: [{ name: 'A' }] });
    assert.deepStrictEqual(mc.get('brandMeta'), { items: [{ name: 'A' }] });
    store['metaCacheV1_brandMeta'].at = Date.now() - 25 * 3600 * 1000;
    assert.strictEqual(mc.get('brandMeta'), null, '超过 1 天应视为未命中');
    mc.put('categoryMeta', { cats: [1], deleted: [] });
    mc.clear('categoryMeta');
    assert.strictEqual(mc.get('categoryMeta'), null, 'clear 后应未命中');
    ok(true, 'meta-cache 运行期：命中 / 超 1 天过期 / clear 清空 都正确');
  } catch (e) {
    ok(false, 'meta-cache 运行期断言失败：' + (e && e.message));
  }
})();

console.log('\n③ 首页库存对齐 / 弹窗缓存');
ok(/const STOCK_TICK_MS = 10 \* 60 \* 1000;/.test(idx) && /const STOCK_RECHECK_MS = 30 \* 60 \* 1000;/.test(idx)
  && />= STOCK_RECHECK_MS;/.test(idx),
  '库存静默对齐 tick 10 分钟 + 兜底复读 30 分钟');
ok(/const day = new Date\(now\)\.toDateString\(\);/.test(idx) && /c\.day === day\) return c\.data/.test(idx)
  && /_popupCfg = \{ at: now, day: day, data: data \}/.test(idx),
  '首页弹窗配置按天（会话内）缓存，popupDirty 仍可清空重查');

console.log('\n④ AI 任务轮询与 AI 栏首屏请求');
ok(/_ensureAppVisHook\(\)/.test(aiSvc) && /wx\.onAppHide/.test(aiSvc) && /if \(_isAppHidden\(\)\) \{ setTimeout\(tick, 1000\); return; \}/.test(aiSvc)
  && /const effNow = function \(\)/.test(aiSvc),
  'waitTask 退后台暂停轮询（零请求），隐藏时长不计入超时');
ok(/elapsed < 4000\) return 700/.test(aiSvc) && /elapsed < 60000\) return 3000/.test(aiSvc) && /return 3500;/.test(aiSvc),
  'waitTask 阶梯放宽（4s 内 700ms → … → 60s 后 3.5s）');
ok(/const \{ waitReady \} = require\('\.\.\/\.\.\/utils\/auth'\)/.test(tabAi)
  && /waitReady\(\)\.then\(\(\) => \{[\s\S]{0,400}ai\.getModels\(\)/.test(tabAi),
  'tab-ai onShow 先等 waitReady 登录就绪，再发 aiConfig（getModels/技能/待审状态）');

console.log('\n⑤ 榜单 / ERP 配置缓存');
ok(/const CACHE_TTL = 30 \* 60 \* 1000;/.test(rank) && /const FLUSH_INTERVAL = 60000;/.test(rank)
  && /const SORT_CACHE_TTL = 30 \* 60 \* 1000;/.test(rank),
  'rank 榜单缓存 30 分钟、上报节流 60s、排序缓存 30 分钟');
ok(/const _ERP_CFG_TTL = 10 \* 60 \* 1000;/.test(erp) && /_erpCfgCache = \{ at: 0, data: null \}/.test(erp)
  && /if \(r && r\.success !== false\) _erpCfgCache = \{ at: Date\.now\(\), data: r \}/.test(erp),
  'erpApiGetConfig 只缓存成功结果 10 分钟；保存前后清空缓存');
ok(/erpSvc\.erpApiGetConfig\(\)/.test(orderSvc) && !/callFunction\('erpApi', \{ action: 'getConfig' \}\)/.test(orderSvc),
  '订单服务复用 services/erp 的配置缓存');

console.log('\n⑥ productPin 读放开、写仍限管理员');
(function () {
  const iGet = pin.indexOf("if (ev.action === 'get')");
  const iAdmin = pin.indexOf('await isAdminOpenid(OPENID)');
  ok(iGet > 0 && iAdmin > iGet && /写操作（置顶 \/ 取消置顶）必须是管理员/.test(pin),
    '读分支在管理员校验之前、写分支在之后（普通用户可读取置顶顺序）');
})();

console.log('\n⑦ 知识沉淀审阅停用');
ok(!/openKbReview/.test(setWxml) && !/kb-num-badge/.test(setWxml) && !/kbPendingTotal/.test(setWxml)
  && !/loadKbPendingCount/.test(setJs) && !/_kbBadgeTimer/.test(setJs),
  '设置页：无知识审阅入口 / 角标 / 60s 轮询');
ok(!/bindtap="openReview"/.test(kbWxml) && !/kb-seg-badge-lg/.test(kbWxml) && !/🗂 知识沉淀审阅/.test(kbWxml) && !/openReview\(/.test(kbJs)
  && !/loadPendingCounts|_badgeTimer/.test(kbJs),
  '知识库页：审阅入口与待审角标轮询已移除');
ok(!/k: 'review'/.test(grJs) && !/bindtap="decidePending"/.test(grWxml) && /tab: 'conflict'/.test(grJs),
  '成长中心：沉淀审阅 tab 与卡片移除，默认落冲突复审');
(function () {
  const i0 = chat.indexOf('async function upsertPendingQtyRule');
  const blk = chat.slice(i0, i0 + 1400);
  ok(i0 > 0 && /return _memId \? \{ _id: _memId, memOnly: true \} : null;/.test(blk)
    && !/ensureWriteAdd\('aiKbPending'/.test(blk) && /recordQtyMemRule\(rule, meta\)/.test(blk),
    'aiChat 数量联动只写永久记忆 aiLearnMem，不再写 aiKbPending');
})();
(function () {
  const i0 = cfg.indexOf("if (decision === 'toPending') {");
  const blk = cfg.slice(i0, i0 + 400);
  ok(i0 > 0 && /skipped: true, reason: '知识沉淀审阅已停用/.test(blk),
    'aiConfig 反馈归因「转待审」直接跳过（不再写 aiKbPending）');
})();
ok(/const FALLBACK = '1\.8\.155';/.test(ver), 'version.js FALLBACK 已同步 1.8.155');

console.log('\n套餐减负守门汇总：失败 ' + bad + ' 条');
process.exitCode = bad ? 1 : 0;
