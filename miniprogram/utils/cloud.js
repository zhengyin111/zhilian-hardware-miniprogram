// utils/cloud.js
// 云函数调用封装。统一 Promise 化，便于业务层 await。
// 失败时把云开发的英文 errCode/errMsg 翻译成可执行的中文提示，避免上线后无从下手。
//
// 🚨 这里同时是**全项目唯一的信息出口守门人**：各页面都是 `e.message` 直接上界面
//   （toast / 弹窗 / 状态条，全项目 40 处），所以只要这一层放出去的是人话，
//   就不会再出现「一大片红字顶掉整屏」的情况。
//   反面教材（v1.0.113 真机截图）：库存状态条上逐字铺着
//     cloud.callFunction.fail Error: errCode: -504003 | errMsg: Invoking task timed out
//     after 3 seconds 更多错误信息请访问: https://docs.cloudbase.net/...
//     (callid: ...) (trace: 9:31:31 start->... abort)
//   成因：下面 /timeout/i 这条分支**匹配不上** "timed out"（里面没有 "timeout" 这个词），
//   于是兜底 `return msg` 把云开发原文整段透传了出去。
const { humanError } = require('./errtext');
// 云函数失败也收进最近运行日志，提交日志时能直接看到「哪个云函数、什么错误」
const applog = require('./applog');

function explainError(err) {
  const msg = (err && (err.errMsg || err.message)) || '';
  const code = err && err.errCode;

  // 函数不存在：最常见，通常是云函数没上传部署，或部署到了另一个环境
  if (code === -501000 || /FunctionName parameter could not be found|FUNCTION_NOT_FOUND/i.test(msg)) {
    return '云函数未部署：请在微信开发者工具中右键 cloudfunctions/ 下对应函数 → 上传并部署（云端安装依赖）';
  }
  // 环境不存在：app.js 的 env 与控制台当前环境 ID 不一致
  if (code === -501005 || /environment not exist|ENV_NOT_FOUND|env not found/i.test(msg)) {
    return '云开发环境不存在：请核对 app.js 中的 env 与云开发控制台的环境 ID 是否一致';
  }
  // 集合不存在：没跑过 initData
  if (/DATABASE_COLLECTION_NOT_EXIST|collection.*not exist/i.test(msg)) {
    return '数据库集合不存在：请在开发者工具中运行一次 initData 云函数初始化集合';
  }
  // 数据库写请求被拒：常见于把嵌套对象写进值为 null 的字段（点号路径无法在 null 上建子字段）
  if (code === -502001 || /DATABASE_REQUEST_FAILED|database request fail/i.test(msg)) {
    return '数据库写入失败：请稍后重试；若持续失败，多为字段结构问题（如在 null 字段上创建子字段），需把嵌套对象整体替换写入';
  }
  // 未初始化 / 基础库过低
  if (/cloud_not_init|Cloud API isn't enabled|cloud init/i.test(msg)) {
    return '云开发未初始化：请确认基础库 ≥ 2.2.3，且 app.js 中 wx.cloud.init 已执行';
  }
  // 客户端 3 秒硬上限（-504003）。注意 /timeout/ 匹配不到 "timed out"，必须显式列出。
  // 「后台接力」任务里它是**常态**（每一步都要连 ERP），所以文案只说事实，不写成故障。
  if (code === -504003 || /-504003|FUNCTIONS_TIME_LIMIT_EXCEEDED|timed out|超时/i.test(msg)) {
    return '响应超时（客户端 3 秒上限），请稍后重试';
  }
  // 兜底：**绝不透传云开发原文**（里面是 errCode / callid / trace / 文档链接，用户一个都用不上）。
  // 只有云函数自己写的中文 errMsg 才值得原样给用户看，是否透传由 humanError 判断。
  return humanError(err, '云服务调用失败，请重试');
}

function callFunction(name, data = {}) {
  return new Promise((resolve, reject) => {
    if (!wx.cloud || typeof wx.cloud.callFunction !== 'function') {
      reject(new Error('cloud_not_init'));
      return;
    }
    wx.cloud.callFunction({
      name,
      data,
      success: (res) => resolve(res.result),
      fail: (err) => {
        const friendly = explainError(err);
        console.error('[云函数 ' + name + '] ' + friendly, err);
        try { applog.record('cloudfail', name + ' errCode=' + ((err && err.errCode) || '') + ' ' + friendly); } catch (e) { /* 忽略 */ }
        // 用中文提示替换原始报错，同时保留 errCode 供业务层判分支
        const e = new Error(friendly);
        e.errCode = err && err.errCode;
        e.raw = err;
        reject(e);
      }
    });
  });
}

module.exports = { callFunction, explainError };
