// services/erp.js
// 小程序订单 → 管家婆云辉煌 ERP：读取/维护映射、拉取待同步订单、生成导入表、回填同步标记。
const { callFunction } = require('../utils/cloud');
// 🚨 这里有一条硬性分界：**界面上出现的文字只用 humanError，技术细节只进 log**。
//   详见 utils/errtext.js 顶部 —— 把原始报错铺到界面上会把整屏顶掉（用户已反馈两次）。
const { humanError, bizError, isSoftTimeout, techLine } = require('../utils/errtext');

function erpOverview() {
  return callFunction('erpSync', { action: 'overview' });
}

function erpSaveConfig(patch) {
  return callFunction('erpSync', Object.assign({ action: 'saveConfig' }, patch));
}

// mapped: 'un' 未映射 / 'done' 已映射 / 其余（空）全部。服务端据此过滤并回传两端计数
function erpListCustomers(keyword, mapped) {
  return callFunction('erpSync', { action: 'listCustomers', keyword: keyword || '', mapped: mapped || 'all' });
}

function erpSaveCustomer(p) {
  return callFunction('erpSync', Object.assign({ action: 'saveCustomer' }, p));
}

// 取消客户映射：删掉整条映射记录（不是清空字段）
function erpClearCustomer(openid) {
  return callFunction('erpSync', { action: 'clearCustomer', openid: openid });
}

// 存量补写：把客户档案 ERP 绑定与 erpCustomers 映射对齐（只补一边有另一边缺，绝不覆盖冲突）
// dryRun=true 只预览不动手；false 才写并回读校验。
function erpBackfillBindings(dryRun) {
  return callFunction('erpSync', { action: 'backfillBindings', dryRun: !!dryRun });
}

// 🚨 改走轻量 listGoodsMap：只读 erpGoods，毫秒级，不再全表扫 products/orders（必撞 3 秒上限）。
function erpListGoods() {
  return callFunction('erpSync', { action: 'listGoodsMap' });
}

function erpSaveGoods(p) {
  return callFunction('erpSync', Object.assign({ action: 'saveGoods' }, p));
}

function erpClearGoods(model) {
  return callFunction('erpSync', { action: 'clearGoods', model: model });
}

function erpListPending() {
  return callFunction('erpSync', { action: 'listPending' });
}

function erpBuildExport(orderIds) {
  return callFunction('erpSync', { action: 'buildExport', orderIds: orderIds || [] });
}

function erpMarkSynced(orderIds, erpBillNo) {
  return callFunction('erpSync', { action: 'markSynced', orderIds: orderIds || [], erpBillNo: erpBillNo || '' });
}

function erpUnmark(orderIds) {
  return callFunction('erpSync', { action: 'unmark', orderIds: orderIds || [] });
}

// —— 直连 ERP（管家婆云辉煌）开单 ——
// v1.8.155：getConfig 读的是「开单是否启用直连」这类低频配置，订单详情 / ERP 配置页每次打开都拉
//   （7 天约 113 次）。改为内存缓存 10 分钟；保存配置成功立刻失效，不会读到旧开关。
const _ERP_CFG_TTL = 10 * 60 * 1000;
let _erpCfgCache = { at: 0, data: null };
function erpApiGetConfig() {
  const now = Date.now();
  if (_erpCfgCache.data && (now - _erpCfgCache.at) < _ERP_CFG_TTL) return Promise.resolve(_erpCfgCache.data);
  return callFunction('erpApi', { action: 'getConfig' }).then(function (r) {
    if (r && r.success !== false) _erpCfgCache = { at: Date.now(), data: r };
    return r;
  });
}

function erpApiSaveConfig(patch) {
  _erpCfgCache = { at: 0, data: null };
  return callFunction('erpApi', Object.assign({ action: 'saveConfig' }, patch)).then(function (r) {
    // 保存成功后缓存已是空的，下次读取自然拿到新配置；失败也清缓存（保守）
    _erpCfgCache = { at: 0, data: null };
    return r;
  });
}

function erpApiTest() {
  return callFunction('erpApi', { action: 'test' });
}

function erpApiDiag() {
  return callFunction('erpApi', { action: 'diag' });
}

function erpApiAccounts() {
  return callFunction('erpApi', { action: 'accounts' });
}

function erpApiSyncGoods(limit) {
  return callFunction('erpApi', { action: 'syncGoods', limit: limit || 60 });
}

// 把 ERP 商品档案整份拉成索引（一片 400 行）。商品映射改成「一次拉全、本地比」后，
// 每次同步先循环建索引（约 5 片），再跑映射 —— 不再逐型号去 ERP 搜。
function erpApiGoodsIndexBuild(chunk) {
  return callFunction('erpApi', { action: 'goodsIndexBuild', chunk: chunk || 0 });
}

// 客户映射一键导入：只写「公司名与 ERP 客户档案名完全一致」的映射，不做模糊对应
function erpApiSyncCustomers(limit) {
  return callFunction('erpApi', { action: 'syncCustomers', limit: limit || 20 });
}

// 需求2/3：手动保存客户映射前，先到 ERP 验证名称/编号是否一致
// ev: { name, code } —— 任一即可；两项都填须都通过且指向同一客户
function erpApiVerifyCustomer(p) {
  return callFunction('erpApi', Object.assign({ action: 'verifyCustomer' }, p));
}

// 职员表（经手人候选名单）：读云端快照（毫秒级）。stale=true 表示快照过期/为空，调 etypeRefresh 重拉
function erpApiEtypeList() {
  return callFunction('erpApi', { action: 'etypeList' });
}
// 从 ERP 现拉职员表并写快照（分页，可能要几秒）
function erpApiEtypeRefresh() {
  return callFunction('erpApi', { action: 'etypeRefresh' });
}

// 需求2：手动保存商品映射前，先到 ERP 验证型号是否一致
// ev: { model, code, ptypeid } —— 编号/ptypeid 任一填写则需匹配，两项都填须都匹配
function erpApiVerifyGoods(p) {
  return callFunction('erpApi', Object.assign({ action: 'verifyGoods' }, p));
}

function erpApiPushOrder(orderId) {
  return callFunction('erpApi', { action: 'pushOrder', orderId: orderId });
}

// 产品列表库存：读云端快照（毫秒级，列表页专用）
function erpApiStockAll() {
  return callFunction('erpApi', { action: 'stockAll' });
}

// 刷新库存：真正连 ERP 拉一次并落库（慢路径，可能撞 3 秒上限，可重复点击累积）
function erpApiStockRefresh() {
  return callFunction('erpApi', { action: 'stockRefresh' });
}

// 按需自愈同步（v1.5.63）：让**云端自己**跑完一轮库存同步，不靠前端接力。
// ⚠️ 这个调用 3 秒后必然 reject（-504003）：服务端要连 ERP 拉十几页。
//    那**不代表失败**，云端会继续跑完并写库 —— 调用方必须忽略错误、别重试、别弹提示。
function erpEnsureStock() {
  return callFunction('erpApi', { action: 'ensureStock' });
}

// ===== 后台任务驱动 =====
// 🚨 为什么要这一层：wx.cloud.callFunction 对同步调用有**约 3 秒的客户端硬上限**
//   （比云函数 config.json 的 timeout 更早生效，报 -504003）。而任何连ERP 的动作
//   （建会话 + 多次 HTTPS 往返）实测都要 5~20 秒，无论怎么优化都过不去。
//   于是「点一下等结果」这个交互模型在本项目根本不可用 —— 表现就是"点了没反应"。
//
// 正确姿势：把长任务拆成「启动 → 反复推进一小步 → 查结果」，
//   每一步都是独立调用、都远小于 3 秒。界面全程可读，进度实时可见。

function erpJobStart(type, payload) {
  return callFunction('erpApi', Object.assign({ action: 'jobStart', type: type }, payload || {}));
}
function erpJobStep(jobId) {
  return callFunction('erpApi', { action: 'jobStep', jobId: jobId });
}
function erpJobPoll(jobId) {
  return callFunction('erpApi', { action: 'jobPoll', jobId: jobId });
}

/**
 * 启动一个后台任务（带重试）。
 *
 * 🚨 为什么要重试：客户端对云函数**同步调用有约 3 秒硬上限**（-504003）。
 *    管理员第一次点「刷新库存」时 erpApi 往往是冷启动，光加载依赖就超过 3 秒，
 *    于是**启动那一次调用被掐断** —— 表现就是「第一次总是失败」。
 *    但服务端其实已经把任务建好了（任务状态存在云端，与这次调用是否返回无关）。
 *    所以正确做法不是弹个报错让用户再点一次，而是：
 *      ① 启动失败/超时 → 等一下重试（此时容器已热，第二次毫秒级返回）；
 *      ② 重试仍不通 → 用只读的 jobPoll 查一次：任务若已存在就直接接着跑，不重复建任务。
 *
 * @param pollId 启动全被掐断时按哪个 jobId 去查「任务其实已建好」。
 *   固定 id 的任务（stock / probe / probeBill）传它自己；cancel 传 'cancel_' + orderId。
 *   🚨 以前这里一律传 ''，查回来永远是 missing —— 冷启动被掐断就只能失败，
 *   白瞎了「任务已建好」这个事实。driveJob 会按类型算好传进来。
 */
async function jobStartWithRetry(type, payload, onProgress, pollId) {
  const TRIES = 3;
  let lastErr = null;
  const tech = [];          // 只进「详情」日志
  for (let i = 0; i < TRIES; i++) {
    try {
      const r = await erpJobStart(type, payload);
      if (r && r.success !== false) return r;
      lastErr = (r && r.errMsg) || '任务启动失败';
      tech.push(techLine(lastErr));
      // 业务性失败（如缺少参数）没必要重试
      if (r && r.success === false && !isSoftTimeout(lastErr)) break;
    } catch (e) {
      lastErr = e;
      tech.push(techLine(e));
    }
    if (i < TRIES - 1) {
      // 界面只说人话。冷启动被 3 秒上限掐断是**常态**，说成「调用失败」只会让人以为坏了。
      onProgress({ progress: '云函数响应较慢，正在重试（' + (i + 2) + '/' + TRIES + '）…', log: tech.slice(-6), step: 0 });
      await sleep(900 + i * 600);
    }
  }

  // 启动调用全被掐断，但服务端可能已建好任务：只读查一次，命中就接着跑（不重复建任务）。
  try {
    const p = await erpJobPoll(pollId || '');
    if (p && p.success !== false && !p.missing) {
      return { success: true, jobId: pollId, progress: p.progress || '', resumed: true };
    }
  } catch (e) { /* 查不到就按失败处理 */ }

  return {
    success: false, ok: false,
    log: ['任务启动失败（已重试 ' + TRIES + ' 次）'].concat(tech.slice(-6)),
    errMsg: humanError(lastErr, '任务启动失败，请稍后重试'), result: null
  };
}

/**
 * 驱动一个后台任务直到结束。
 *
 * @param opts.type     'stock' | 'cancel'
 * @param opts.payload  附加参数（如 orderId）
 * @param opts.force    忽略缓存强制重跑（仅 stock）
 * @param opts.onProgress({progress, log, step})
 * @param opts.onDone({ok, result, log})
 * @param opts.maxSteps 安全阀：最多推进多少步，防止异常情况下无限循环
 * @param opts.stepDelay 每步之间的间隔（毫秒），给云函数留出冷启动余量
 */
async function driveJob(opts) {
  const type = opts.type;
  const maxSteps = opts.maxSteps || 40;
  const stepDelay = opts.stepDelay != null ? opts.stepDelay : 300;
  const onProgress = opts.onProgress || function () {};

  const started = await jobStartWithRetry(
    type, Object.assign({ force: !!opts.force }, opts.payload || {}), onProgress,
    // 启动被 3 秒掐断时按哪个 id 去查「任务已建好」：固定 id 的任务查它自己，
    // cancel 查 'cancel_' + orderId（服务端就是用这个 id 建的任务）。
    opts.pollId || (type === 'stock' ? 'stock'
      : (type === 'probe' ? 'probe'
        : (type === 'probeBill' ? 'probeBill'
          : (type === 'cancel' && opts.payload && opts.payload.orderId ? 'cancel_' + opts.payload.orderId : ''))))
  );
  if (!started || started.success === false) {
    return {
      ok: false, log: (started && started.log) || [(started && started.errMsg) || '任务启动失败'],
      errMsg: (started && started.errMsg) || '任务启动失败', result: started || null
    };
  }
  // 快照仍在有效期内 → 云端直接跳过，没必要空跑
  if (started.skipped) {
    return { ok: true, skipped: true, log: [started.reason || '无需刷新（数据仍新鲜）'], result: started };
  }
  const jobId = started.jobId;
  if (!jobId) return { ok: false, log: ['任务启动但未返回 jobId'], result: started };

  let lastLog = started.progress || '';
  const tech = [];
  let slow = 0;
  // 总时长上限：状态条不能无限转下去。到点就如实说「后台还在继续」，让用户先去干别的。
  const deadline = Date.now() + (opts.budgetMs || 150000);

  for (let i = 0; i < maxSteps; i++) {
    if (Date.now() > deadline) {
      return {
        ok: false, soft: true, slowSteps: slow, result: null,
        log: tech.slice(-10).concat(['已到时长上限，后台任务仍在继续']),
        errMsg: '同步较慢，后台仍在继续；稍后点「刷新」看结果即可'
      };
    }
    let res = null;
    try {
      res = await erpJobStep(jobId);
    } catch (e) {
      // 🚨 单步调用被 3 秒上限掐断是**常态，不是故障**（库存每步要连两次 ERP）。
      //   服务端那一步照样会跑完，所以这里：
      //     ① 界面只说人话（绝不把 errCode/callid/trace 铺到状态条上 —— 真机截图里那两屏红字就是这么来的）；
      //     ② 原始报错进 tech，由「详情」按需查看；
      //     ③ 先只读轮询一次（毫秒级），确认服务端是不是已经把这一步跑完了。
      slow++;
      tech.push('第 ' + (i + 1) + ' 步响应超时：' + techLine(e));
      onProgress({ progress: '正在从 ERP 取数…', log: tech.slice(-10), step: i + 1, slow: true });

      const p = await pollSafe(jobId);
      if (p && p.state === 'done') {
        // 服务端日志更完整（它知道取到多少条），客户端这几条超时记录也留着 ——
        // 排查「为什么点了半天」时，两边的时间线都要看得到。
        const merged = ((p.log || []).concat(tech.slice(-4))).slice(-10);
        return { ok: true, result: p.result || {}, log: merged, slow: true };
      }
      if (p && p.state === 'failed') {
        const r = p.result || {};
        const manual = !!r.needManual;
        return {
          ok: false, result: r, log: (p.log || tech).slice(-10), slow: true,
          needManual: manual,
          // 需要人工介入 → 保留云函数写的完整中文（含单号/等待时长），进弹窗；
          // 普通失败 → 只会出现在状态条/toast 上，压成一句话。
          errMsg: manual ? bizError(r.errMsg, '任务未完成') : humanError(r.errMsg, '任务未完成')
        };
      }
      if (p && p.missing) {
        return { ok: false, soft: true, log: tech.slice(-10), errMsg: '任务已失效，请再点一次刷新' };
      }
      await sleep(slow >= 3 ? 1500 : 1000);
      continue;
    }
    if (!res || res.success === false) {
      const msg = (res && res.errMsg) || '任务推进失败';
      return { ok: false, log: (res && res.log) || tech.slice(-10), result: res, errMsg: humanError(msg, '任务推进失败') };
    }
    if (res.missing) {
      return { ok: false, soft: true, log: ['任务已失效（可能已超时清理），请重试一次。'], errMsg: '任务已失效，请重试一次' };
    }
    const log = res.log || [];
    onProgress({ progress: res.progress || lastLog, log: log, step: i + 1 });

    if (res.state === 'done') {
      return { ok: true, result: res.result || {}, log: log, skipped: false, slowSteps: slow };
    }
    if (res.state === 'failed') {
      const r = res.result || {};
      const manual = !!r.needManual;
      return {
        ok: false, result: r, log: log,
        needManual: manual,
        errMsg: manual ? bizError(r.errMsg, '任务未完成') : humanError(r.errMsg, '任务未完成')
      };
    }
    // 未结束：稍等再推进一步（不要紧密循环，避免把云函数打热）
    if (stepDelay > 0) await sleep(stepDelay);
  }
  return {
    ok: false, soft: true, slowSteps: slow, result: null,
    log: tech.slice(-10).concat(['已达到最大步数，任务可能还在后台继续；稍后刷新页面查看结果。']),
    errMsg: '同步步数较多，后台仍在继续；稍后刷新查看结果'
  };
}

// 只读查任务状态：失败/超时都当「查不到」，绝不因为它再抛一次错把主流程带崩。
async function pollSafe(jobId) {
  try {
    const p = await erpJobPoll(jobId);
    return (p && p.success !== false) ? p : null;
  } catch (e) { return null; }
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

module.exports = {
  erpOverview, erpSaveConfig,
  erpListCustomers, erpListGoods, erpSaveCustomer, erpSaveGoods,
  erpClearCustomer, erpClearGoods, erpBackfillBindings,
  erpListPending, erpBuildExport, erpMarkSynced, erpUnmark,
  erpApiGetConfig, erpApiSaveConfig, erpApiTest, erpApiDiag, erpApiAccounts,
  erpApiSyncGoods, erpApiGoodsIndexBuild, erpApiSyncCustomers, erpApiPushOrder, erpApiStockAll, erpApiStockRefresh, erpEnsureStock,
  erpApiVerifyCustomer, erpApiVerifyGoods,
  erpApiEtypeList, erpApiEtypeRefresh,
  erpJobStart, erpJobStep, erpJobPoll, driveJob
};
