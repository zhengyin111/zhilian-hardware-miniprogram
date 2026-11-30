// utils/errtext.js
// 把「云函数 / 网络抛出的一坨原始报错」压成一句人话。
//
// 🚩 为什么必须单独封一层：
//   wx.cloud.callFunction 超时抛出来的原始文本长这样（真机截图里它逐字铺满了整个库存状态条）
//     cloud.callFunction.fail Error: errCode: -504003 | errMsg: Invoking task timed out
//     after 3 seconds 更多错误信息请访问: https://docs.cloudbase.net/error-code/basic/
//     FUNCTIONS_TIME_LIMIT_EXCEEDED (callid: 1791687691416-0.7525379160636108)
//     (trace: 9:31:31 start->9:31:33 normal poll->9:31:35 system error (Error: errCode: -504003 ... abort)
//   它又长又吓人，而且**没有一个字是用户可以照着做的**。用户反馈「一失败就糊一脸」，
//   指的就是它：界面被一大片红字顶掉，商品列表全被挤走。
//
// 分工（记住这条线，别再混）：
//   ① 界面上出现的文字 → 只用 humanError()，一句话说清「发生了什么、要不要管」；
//   ② 排查用的技术细节 → 走 techLine()，攒进日志，由用户点「详情」按需查看。
//
// ⚠️ 一个例外：云函数**自己写的** errMsg 是给人看的业务话（如「ERP 账号未配置完整」），
//   这种要原样透传，不能一律替换成通用文案 —— 否则用户永远不知道错在哪。

// 客户端对云函数同步调用有约 3 秒硬上限（-504003）。它和真正的故障必须区分开：
// 在我们的「后台接力」设计里，被掐断只说明**这一步比 3 秒慢**，服务端照样会跑完。
const TIMEOUT_RE = /-504003|FUNCTIONS_TIME_LIMIT_EXCEEDED|Invoking task timed out|task timed out|3 秒上限/i;

// 错误码 → 一句能照着做的人话。按顺序匹配，命中即返回。
//
// ⚠️ 这里的文案会被用在**所有**场景（不只接力任务），所以只写客观事实 + 下一步；
//   「后台仍在继续」这种带前提的话由调用方在有把握时自己写（见 services/erp.js）。
const CODE_HINTS = [
  { re: TIMEOUT_RE, text: '响应超时（客户端 3 秒上限），请稍后重试' },
  { re: /-404011|FUNCTION_NOT_FOUND/i, text: '云函数不存在：可能还没部署（开发工具里右键上传并部署）' },
  { re: /-502005|DATABASE_COLLECTION_NOT_EXIST/i, text: '数据库集合不存在，请先在云开发控制台建好' },
  // 单条文档不存在（doc().get() 会抛这个，不是返回 null）。后台定时任务最容易撞：
  // 痕迹文档/任务文档第一次读时还没建出来，整轮同步就死在这一句上。
  { re: /document\.get:fail|document .*does not exist|DOCUMENT_NOT_EXIST|-502004/i, text: '云端缺少一条配置文档，该步骤无法继续（需在云开发控制台补建）' },
  { re: /-502003|DATABASE_PERMISSION_DENIED/i, text: '数据库权限不足，请检查该集合的权限设置' },
  // 🚨 必须排在 -501000「网络不通」之前：EXCEED_MAX_RESPONSE_SIZE 也带 -501000，
  //    但它不是网络问题，按「网络不通」提示会误导排查方向（2026-10-23 线上实录）。
  { re: /EXCEED[-_ ]?MAX[-_ ]?RESPONSE[-_ ]?SIZE|response size exceeded/i, text: '数据量过大：单次返回超过 1MB 上限（新版前端已自动分页，若仍出现请把小程序更新到最新版本）' },
  { re: /-501000|ERR_NETWORK|ENOTFOUND|ECONNREFUSED|socket hang up|网络异常/i, text: '网络不通，检查网络后重试' },
  { re: /-4100[0-9]|登录态失效/i, text: '登录态已失效，退出重新进入小程序即可' },
  // 环境级故障：欠费停服 / 函数被禁 / 资源不可用 —— 这类故障所有云函数都会挂，文案直接给出排查位置
  { re: /-501007|function.*(disabled|forbidden)|forbidden.*function/i, text: '云函数已被禁用，请到云开发控制台启用后再试' },
  { re: /欠费|停服|service.*not available|environment.*(unavailable|suspended)|RESOURCE_EXHAUSTED|配额/i, text: '云服务环境不可用（可能欠费停服或资源超限），请到云开发控制台查看环境状态' },
  // 云函数本体执行崩溃（代码运行异常）：-504001/-504002/-504005 等
  // 🚨 -504002 单独拆一条：它是「Cannot find module」，几乎只有一个成因 ——
  //    部署时云端没装上 node_modules，函数 require('wx-server-sdk') 直接崩。
  //    这个坑的特征是「同一个环境里，一批新部署的函数全挂，老函数全好」，
  //    混在通用的「代码运行异常」里根本无从下手，必须一眼认出。
  { re: /-504002|Cannot find module|找不到模块/i, text: '云函数缺少依赖（部署时未装 node_modules），需重新部署该云函数' },
  { re: /-50400[125]|Invoking task failed|function.*execution.*(error|fail)|云函数执行/i, text: '云函数执行出错（云端代码运行异常），请把本页截图发给技术' }
];

// 从各种形态的错误对象里取出原始文本。云函数的失败有的走 throw，有的走 {success:false,errMsg}，
// 字段名还不统一（errMsg / message / errorMsg / msg）—— 统一在这里兜住。
function pick(e) {
  if (e == null) return '';
  if (typeof e === 'string') return e;
  if (e instanceof Error && e.message) return String(e.message);
  return String(e.errMsg || e.message || e.errorMsg || e.msg || '');
}

// 完整文本：message + 被封装的云开发原文（utils/cloud.js 把统一提示写进 message，
// 原始 errCode/errMsg 留在 e.raw）。**判断错误码只看这个**，否则翻译过一次之后
// 就再也认不出 -504003 了。
function fullText(e) {
  const a = pick(e);
  const b = (e && typeof e === 'object' && e.raw) ? pick(e.raw) : '';
  if (!b || b === a) return a;
  return a + ' ' + b;
}

// 压成单行 + 限长。多行文本（云函数日志式 errMsg）直接铺到界面上会吃掉半屏。
function oneLine(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return (max && t.length > max) ? (t.slice(0, max - 1) + '…') : t;
}

// 去掉纯技术噪声。留着它们除了占地方没有任何用处。
function stripNoise(s) {
  return oneLine(String(s || '')
    .replace(/cloud\.callFunction\.(fail|fail:)?\s*/gi, '')
    .replace(/^Error:\s*/i, '')
    .replace(/https?:\/\/\S+/g, '')          // 文档链接：界面上没人会照着点
    .replace(/\(callid:[^)]*\)/gi, '')
    .replace(/\(trace:[^)]*\)/gi, '')
    .replace(/更多错误信息请访问[:：]?/g, '')
    .replace(/errCode:\s*-?\d+\s*\|?/gi, '')
    .replace(/errMsg:\s*/gi, '')
    // 云函数自己加的「异常：」前缀只是分类标签，界面上没有任何信息量
    .replace(/^异常[:：]\s*/, ''), 0);
}

function hasCJK(s) { return /[\u4e00-\u9fa5]/.test(String(s || '')); }

/**
 * 界面文案：把任意错误变成一句话。
 * @param {*} e         错误对象 / 字符串 / 云函数返回体
 * @param {string} fallback 实在看不出名堂时用的兜底话（必须是可读的中文）
 */
function humanError(e, fallback) {
  const all = fullText(e);
  if (!all) return fallback || '操作未完成，请重试';
  // 先按错误码判定：连 -504003 这种翻译过一次都要认得出，所以匹配的是完整文本
  for (let i = 0; i < CODE_HINTS.length; i++) {
    if (CODE_HINTS[i].re.test(all)) return CODE_HINTS[i].text;
  }
  const cleaned = stripNoise(pick(e));
  // 清完只剩英文技术噪声（Network Error / aborted 之类）→ 不硬凑，交给调用方的兜底话
  if (!cleaned) return fallback || '操作未完成，请重试';
  if (!hasCJK(cleaned)) return fallback || '操作未完成，请重试';
  return oneLine(cleaned, 48);
}

/** 是否为「被客户端 3 秒上限掐断」。接力任务要靠它区分「常态」与「真失败」。 */
function isSoftTimeout(e) {
  return TIMEOUT_RE.test(fullText(e));
}

// 技术原文的特征。任何要「原样展示」的通道都必须先过这一关。
const LEAK_RE = /errCode|errMsg|callid|trace|cloudbase\.net|cloud\.callFunction/i;

/**
 * 业务长文通道：给「需要人工介入」的弹窗用。
 *
 * 云函数在需要人工收尾时会写一段**给人照做的**中文（如「缺少 ERP 单据ID，
 * 需人工在管家婆删除 BJ20261009-0001」、账号锁定时的剩余等待时间）。
 * 这类文案不能走 humanError —— 压成一行 48 字会把单号、剩余等待时间截掉，
 * 用户就不知道该干什么了。但它同样必须先把技术原文挡在门外。
 */
function bizError(e, fallback) {
  const shown = stripNoise(pick(e));
  if (shown && hasCJK(shown) && !LEAK_RE.test(shown)) return oneLine(shown, 200);
  return humanError(e, fallback);
}

/**
 * 技术日志行：保留错误码 + 有信息量的那一段，单行限长。
 * 只进「详情」日志，永远不要拿去绑界面。
 */
function techLine(e, max) {
  const raw = fullText(e) || (e == null ? '' : String(e));
  if (!raw) return '';
  const code = (raw.match(/errCode:\s*(-?\d+)/i) || [])[1];
  const head = stripNoise(raw);
  const parts = [];
  if (code) parts.push('errCode ' + code);
  // 去噪后没剩下什么的话，至少留原始文本的开头，别丢排查线索
  const body = head || oneLine(raw, 80);
  if (body && body.indexOf(parts.join('')) !== 0) parts.push(body);
  return oneLine(parts.join(' · '), max || 140);
}

module.exports = { humanError, bizError, isSoftTimeout, techLine, oneLine, pick, fullText };
