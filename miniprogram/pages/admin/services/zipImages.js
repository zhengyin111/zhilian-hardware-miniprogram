// pages/admin/services/zipImages.js
// 管理员批量传产品图的前端驱动：
//   ① 把选中的 zip 传到云存储临时目录；
//   ② 循环调用 zipImages.process 驱动后台接力（解压 + 按型号匹配 + 上传），
//      每步远小于 3 秒，被 3 秒上限掐断就续跑（服务端那步照样跑完）。
// 🚨 界面只出人话：错误走 humanError / bizError，技术细节进页面「技术详情」（见 utils/errtext.js）。
// 🚨 只被 admin 分包用（pages/admin/zip-images）：必须留在分包内，
//    否则主包会多出一个「主包未使用的 JS 文件」（代码质量扫描 未通过）。
const { callFunction } = require('../../../utils/cloud');
const { humanError, isSoftTimeout } = require('../../../utils/errtext');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// 🚨 上传失败最常见的一句（2026-10-13 事故，用户看到的「压缩包上传失败：cloud.uploadFile:fail undefined . uploa…」）：
//      cloud.uploadFile:fail undefined . uploadFile:fail createUploadTask:fail file not found
//    它跟网络、跟云存储限额都无关 —— 意思是**上传任务打不开我们交给它的那个 filePath**。两个真实诱因：
//      ① 开发者工具 / PC 微信里 chooseMessageFile 给回的是 `http://tmp/...` 这类虚拟路径，上传任务读不到；
//      ② 选完放了一会儿，临时文件已被系统回收（临时文件有存活期，不是「选择成功就永久可读」）。
//    对策：上传前先探活；读不到就把文件复制进小程序自己的沙箱目录（USER_DATA_PATH）再传，用完即删。
//    ⚠️ 绝不能再把 errMsg 直接拼进界面文案：那句话有 90+ 字符，界面会被截断成「…uploa…」，
//       排查的人拿到的是一句没有信息量的话（本次就是这么被卡住的）。
function fsm() { return wx.getFileSystemManager(); }

function userDir() {
  try { return (wx.env && wx.env.USER_DATA_PATH) || ''; } catch (e) { return ''; }
}

function canRead(p) {
  if (!p) return false;
  try {
    const f = fsm();
    // 老基础库没有 accessSync：不拦，交给上传去试（真机上临时路径本来就可读）
    if (typeof f.accessSync !== 'function') return true;
    f.accessSync(p);
    return true;
  } catch (e) { return false; }
}

/**
 * 把「选中的文件路径」规整成上传接口一定读得到的本地路径。
 * @param {string} tempPath
 * @param {string} name
 * @param {boolean} [force] 无视探活结果强制复制一份（第一次上传报「打不开文件」时用）
 * @returns {{path:string, copy:boolean}} copy=true 表示是沙箱副本，调用方用完必须删
 */
function toReadable(tempPath, name, force) {
  if (!force && canRead(tempPath)) return { path: tempPath, copy: false };
  const dir = userDir();
  if (!dir || !tempPath) return { path: tempPath, copy: false };
  const safe = String(name || 'pkg.zip').replace(/[^\w.\-]/g, '_');
  const dest = dir + '/zip_up_' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '_' + safe;
  try {
    fsm().copyFileSync(tempPath, dest);
  } catch (e) {
    return { path: tempPath, copy: false };  // 复制不了：仍拿原路径去试，让报错如实暴露
  }
  return { path: dest, copy: true };
}

function rmQuiet(p) { try { fsm().unlinkSync(p); } catch (e) {} }

function rawMsg(err) {
  return String((err && (err.errMsg || err.message)) || '');
}

function shortPath(p) {
  const s = String(p || '');
  return s.length > 42 ? ('…' + s.slice(-41)) : s;
}

function sizeText(size) {
  const n = Number(size || 0);
  if (!n) return '未知';
  return n > 1024 * 1024 ? ((n / 1024 / 1024).toFixed(1) + 'MB') : (Math.round(n / 1024) + 'KB');
}

// 把上传失败翻成「人话 + 可复制的技术详情」。
// 🚨 人话必须放在 message（界面经 humanError/bizError 取 message）；技术原文挂 raw，只进页面「技术详情」。
// 🚨 权限判断必须放在 exceed 判断**之前**：STORAGE_EXCEED_AUTHORITY（安全规则拒绝读写）
//    字面上也含 "EXCEED"，会被超限正则误命中 —— 2026-11-05 实锤：1.8MB 的 zip 被报成
//    「超过云存储单文件上限」，误导用户去分批压缩，实际是云存储安全规则没放开。
function uploadError(err, tempPath, name, size, cloudPath, copied) {
  const raw = rawMsg(err);
  const e = new Error(
    /file not found|not found|文件不存在/i.test(raw)
      ? '读不到选中的压缩包：临时文件已失效或被系统回收。请重新选择后立即上传；若在开发者工具里，请改用真机微信或 PC 微信。'
      : (/timeout|超时/i.test(raw)
        ? '压缩包上传超时，请检查网络后重试'
        : (/EXCEED_AUTHORITY|no access right|ACCESS_DENIED|permission|权限/i.test(raw)
          ? '云存储拒绝了本次上传（安全规则权限不足）。请到「云开发控制台 → 存储 → 权限设置」改为「所有用户可读，仅创建者可读写」后重试。'
          : (/exceed|too large|too big|超出|超过/i.test(raw)
            ? '压缩包超过云存储单文件上限，请分批压缩后再传'
            : '压缩包上传失败，请重试（网络波动或云端拒绝了本次上传）')))
  );
  e.raw = 'cloud.uploadFile 失败：' + (raw || '无报错信息')
    + '｜文件=' + (name || '未命名') + '｜大小=' + sizeText(size) + '（' + Number(size || 0) + ' 字节）'
    + '｜本地路径=' + shortPath(tempPath) + '（' + (copied ? '已复制进沙箱' : '未复制') + '）'
    + '｜云端路径=' + cloudPath;
  return e;
}

function doUpload(filePath, cloudPath) {
  return new Promise(function (resolve, reject) {
    wx.cloud.uploadFile({
      cloudPath: cloudPath,
      filePath: filePath,
      success: function (res) {
        // fileID 必须是 cloud:// 形式，否则云函数 downloadFile 无法定位文件 → 后续「下载失败」
        if (res && res.fileID && String(res.fileID).indexOf('cloud://') === 0) {
          resolve(res.fileID);
          return;
        }
        const e = new Error('压缩包上传失败：云端未返回有效的文件标识（非 cloud://）');
        e.raw = 'wx.cloud.uploadFile success 但未返回 cloud:// 的 fileID｜云端路径=' + cloudPath
          + '｜实际返回=' + JSON.stringify(res && res.fileID);
        reject(e);
      },
      fail: function (err) { reject(new Error(rawMsg(err) || '未知错误')); }
    });
  });
}

/**
 * 把选中的 zip 传到云存储，返回 fileID。
 * @param {string} tempPath chooseMessageFile 给回的文件路径
 * @param {string} name     文件名（用于云端路径）
 * @param {number} [size]   字节数（仅用于报错文案）
 */
async function uploadZip(tempPath, name, size) {
  const safe = String(name || 'pkg.zip').replace(/[^\w.\-]/g, '_');
  const cloudPath = 'tmp/zip/' + Date.now() + '_' + safe;
  let cand = toReadable(tempPath, name, false);
  try {
    try {
      return await doUpload(cand.path, cloudPath);
    } catch (e1) {
      // 「打不开文件」是唯一值得换一条路径再试的错误：原路径可能是虚拟路径或已被回收
      if (e1 instanceof Error && e1.raw) throw e1;   // 已是带详情的人话错误，原样上抛
      if (!cand.copy && /file not found|not found|文件不存在/i.test(rawMsg(e1))) {
        const alt = toReadable(tempPath, name, true);
        if (alt.copy) {
          cand = alt;
          try { return await doUpload(cand.path, cloudPath); }
          catch (e2) { throw uploadError(e2, tempPath, name, size, cloudPath, true); }
        }
      }
      throw uploadError(e1, tempPath, name, size, cloudPath, cand.copy);
    }
  } finally {
    if (cand.copy) rmQuiet(cand.path);   // 沙箱副本只在本次上传期间需要，传完立刻删（别占用户目录配额）
  }
}

/**
 * 驱动一次批量传图接力。
 * @param fileID     已上传到云存储的 zip fileID
 * @param onProgress({progress, done, total})
 * @returns {ok, report, matched, total, soft?}
 */
async function runZipImport(fileID, onProgress) {
  let jobId = null;
  let lastTotal = 0;
  let lastReport = null;
  // 🚨 启动（下载+解压+枚举）连续失败上限：还没拿到 jobId 就一直"重试"会白等 20 分钟，
  //    用户只会看到「0 张」。连续失败到上限就直接如实报错，让人知道是没启动成功。
  let startFails = 0;
  // 🚨 「启动」（下载 + 解压 + 枚举）被云函数超时掐断是**常态**：服务端超时只有 3 秒，
  //    首次调用还要吃冷启动。服务端解压完成后会把 zip 放进实例缓存，所以紧随其后的重试
  //    只需「枚举 + 建任务文档」，几十毫秒就能返回 jobId —— 多给几次机会是必要的，不是浪费。
  const MAX_START_FAIL = 6;
  const MAX_STEPS = 400;       // 安全阀：异常情况下不至于死循环
  const deadline = Date.now() + 20 * 60 * 1000;

  for (let i = 0; i < MAX_STEPS; i++) {
    if (Date.now() > deadline) {
      return { ok: false, soft: true, total: lastTotal, report: lastReport, errMsg: '处理较慢，后台仍在继续；稍后到「商品管理」刷新即可看到图片' };
    }
    const data = { action: 'process' };
    if (jobId) data.jobId = jobId; else data.fileID = fileID;

    let res = null;
    let callErr = null;
    try {
      res = await callFunction('zipImages', data);
    } catch (e) {
      // 被超时掐断（-504003）是常态：服务端那步照样跑完，重试续跑即可。
      callErr = e;
    }

    if (callErr) {
      // 非超时的失败（云函数不存在 / 网络不通 / 权限不足…）重试一万次也没用，立刻如实报错，
      // 否则用户要白等 6 轮才看到一句与真实原因无关的「请确认压缩包为 .zip」。
      if (!isSoftTimeout(callErr)) {
        throw new Error(humanError(callErr, '批量传图失败'));
      }
      if (!jobId) {
        // 还没拿到 jobId，说明"启动"这一步就没跑完 —— 多试几次仍不行就是真启动失败
        startFails++;
        if (startFails >= MAX_START_FAIL) {
          return {
            ok: false, soft: false, total: 0, report: lastReport,
            errMsg: '后台处理未能启动：压缩包的下载/解压没在云函数限定时间内跑完。大包常因云函数超时（默认 3 秒）在「下载」那步被掐断——请到「云服务」控制台把 zipImages 的超时调到 60 秒，再把单卷控制在 90MB 左右重试。'
          };
        }
      }
      // 续跑：已有 jobId 直接接着 step；还没拿到 jobId 就带 fileID 重新启动（重新解压枚举，幂等）。
      if (onProgress) onProgress({ progress: '正在处理压缩包…', done: 0, total: lastTotal });
      await sleep(900);
      continue;
    }

    if (!res || res.success === false) {
      throw new Error(humanError(res && res.errMsg, '批量传图失败'));
    }

    if (res.missing) {
      // 任务丢失（可能已被清理）：从头带 fileID 重新启动
      jobId = null;
      await sleep(300);
      continue;
    }

    jobId = res.jobId || jobId;
    if (jobId) startFails = 0;
    if (res.total) lastTotal = res.total;
    if (res.report) lastReport = res.report;
    if (onProgress) {
      onProgress({
        progress: res.progress || ('已处理 ' + (res.done || 0) + '/' + (res.total || 0)),
        done: res.done || 0,
        total: res.total || lastTotal
      });
    }
    if (res.finished) {
      return {
        ok: true,
        report: res.report || {},
        matched: res.matched || 0,
        total: res.total || 0
      };
    }
    await sleep(300);
  }

  return { ok: false, soft: true, total: lastTotal, report: lastReport, errMsg: '处理步数较多，后台仍在继续；稍后刷新查看结果' };
}

module.exports = { uploadZip, runZipImport };
