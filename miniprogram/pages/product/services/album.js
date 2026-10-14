// pages/product/services/album.js
// 「保存图片到相册」的统一入口（商品详情大图用）。
//
// 🚨 只被 pages/product 分包引用 → 必须留在分包内（对齐 pages/order/services、pages/admin/services 的约定）。
//    若放到主包 utils/ 下，微信「代码质量扫描」会判「主包内不应存在主包未使用的 JS 文件」。
//
// 🚨 为什么不能把图片地址直接喂给 wx.saveImageToPhotosAlbum：
//    它只认「本地临时 / 永久文件路径」，商品图存的是**云存储 fileID**（cloud://…）或网络地址，
//    直接传必然 fail。必须先落成本地临时文件再保存。
//
// 🚨 客户端 wx.cloud.downloadFile 的返回字段是 **tempFilePath**。
//    云函数里 @cloudbase/node-sdk 的同名接口返回的是 **fileContent**（根本没有 tempFilePath）——
//    2026-10-13 已经因为两边混用出过一次线上事故（下载永远判失败 → 白等退避 → 云函数被超时强杀）。
//    这里绝不能再照抄服务端写法。
//
// 🚨 「保存到相册」是隐私接口，失败分五类，救法完全不同（同 utils/clipboard.js 的分类思路）：
//    1) scope  ：mp 后台《用户隐私保护指引》没勾「相册（仅写入）」→ 重试/授权都救不了，只能改配置；
//    2) system ：用户在**手机系统**里禁了微信的照片权限（iOS 上很常见）→ 只能去手机设置开；
//    3) denied ：小程序层被拒 → wx.openSetting 还有救；
//    4) domain ：网络图片所在域名不在「下载合法域名」白名单 → 只能去后台加；
//    5) other  ：瞬时失败 → 重试即可。
//    只报一句「保存失败」等于把排查成本全推给用户，所以每类都给一句能照做的话。
const modal = require('../../../utils/modal');

// 重试节奏：首次立即，之后递增间隔（给原生层一点喘息时间）。
// ⚠️ 别加长退避：本函数在用户点击后同步等待，退避变成用户干等。
const RETRY_DELAYS = [0, 260];

const SCOPE_HINT = '小程序后台未声明「相册（仅写入）」权限，保存不了。请管理员到 mp 后台 → 设置 → 服务内容声明 → 用户隐私保护指引 → 编辑，勾选「相册（仅写入）」后提交，重新进入小程序即可。';
const SYSTEM_HINT = '手机的「设置 → 微信」里没有打开照片/相册权限，微信无法写入相册。请到手机设置里允许微信访问照片后再试。';
const DENIED_HINT = '你没有允许「保存到相册」，图片没能保存。需要时可在右上角「···」→「设置」里打开相册权限后重试。';
const DOMAIN_HINT = '这张图存在外部网址上，而该网址没在小程序后台的「downloadFile 合法域名」里，无法下载。请联系管理员把图片放到云存储，或把域名加入白名单。';

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

/**
 * 失败原因归类。顺序敏感：'system deny' 必须排在通用 deny 之前。
 * @returns {'scope'|'system'|'denied'|'domain'|'cancel'|'other'}
 */
function classify(msg) {
  const m = String(msg || '');
  if (/scope is not declared|privacy agreement|未声明|not declared/i.test(m)) return 'scope';
  if (/system\s*deny|system permission|系统.*拒绝|用户系统/i.test(m)) return 'system';
  if (/not in domain list|url not in|domain list/i.test(m)) return 'domain';
  if (/cancel/i.test(m)) return 'cancel';
  if (/privacy|auth|deny|denied|permission|authorize/i.test(m)) return 'denied';
  return 'other';
}

/** 按类别给出「能照做」的人话。raw 只在无法归类时才用于展示 */
function friendly(kind, raw) {
  if (kind === 'scope') return SCOPE_HINT;
  if (kind === 'system') return SYSTEM_HINT;
  if (kind === 'denied') return DENIED_HINT;
  if (kind === 'domain') return DOMAIN_HINT;
  if (kind === 'cancel') return '已取消保存。';
  return '保存失败：' + (raw || '未知错误') + '。请稍后重试。';
}

/* ---------- 第一阶段：把图片落成本地临时文件（saveImageToPhotosAlbum 只认本地路径） ---------- */

// 单次下载。cloud:// 走云存储，http(s) 走普通下载，其余（已是本地路径）直接放行。
function downloadOnce(src) {
  return new Promise(function (resolve) {
    const isCloud = /^cloud:\/\//i.test(src);
    const isHttp = /^https?:\/\//i.test(src);
    try {
      if (isCloud) {
        wx.cloud.downloadFile({
          fileID: src,
          success: function (res) {
            // 🚨 客户端字段名是 tempFilePath；写成 fileContent 就永远判失败
            const p = (res && res.tempFilePath) || '';
            resolve({ ok: !!p, path: p, errMsg: p ? '' : '云存储未返回临时文件路径' });
          },
          fail: function (e) {
            resolve({ ok: false, path: '', errMsg: String((e && e.errMsg) || e || '云存储下载失败') });
          }
        });
      } else if (isHttp) {
        wx.downloadFile({
          url: src,
          success: function (res) {
            const p = (res && res.tempFilePath) || '';
            const ok = !!p && res.statusCode === 200;
            resolve({ ok: ok, path: p, errMsg: ok ? '' : ('图片下载失败（HTTP ' + ((res && res.statusCode) || '?') + '）') });
          },
          fail: function (e) {
            resolve({ ok: false, path: '', errMsg: String((e && e.errMsg) || e || '图片下载失败') });
          }
        });
      } else {
        // 本地路径（临时文件 / 沙箱路径）直接用，不再下载
        resolve({ ok: !!src, path: src, errMsg: src ? '' : '图片地址为空' });
      }
    } catch (e) {
      // 老基础库上个别机型会直接 throw，必须接住，否则整个保存流程静默中断
      resolve({ ok: false, path: '', errMsg: '图片下载异常：' + String((e && e.message) || e) });
    }
  });
}

async function ensureLocal(src) {
  let last = '';
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    if (RETRY_DELAYS[i]) await sleep(RETRY_DELAYS[i]);
    const r = await downloadOnce(src);
    if (r.ok) return r;
    last = r.errMsg;
  }
  return { ok: false, path: '', errMsg: last || '图片下载失败' };
}

/* ---------- 第二阶段：权限（询问 / 引导开设置页） ---------- */

const ALBUM_SCOPE = 'scope.writePhotosAlbum';

function getAuthSetting() {
  return new Promise(function (resolve) {
    try {
      wx.getSetting({
        success: function (r) { resolve((r && r.authSetting) || {}); },
        fail: function () { resolve({}); }
      });
    } catch (e) { resolve({}); }
  });
}

function authorizeScope(scope) {
  return new Promise(function (resolve) {
    try {
      wx.authorize({
        scope: scope,
        success: function () { resolve(true); },
        fail: function () { resolve(false); }
      });
    } catch (e) { resolve(false); }
  });
}

// openSetting 必须在用户交互后调用：本函数只在用户点了「保存图片」的链路里被调起，
// 中间那次 wx.showModal 的确认本身也是用户交互，所以是合规的。
function openSettingFor(scope) {
  return new Promise(function (resolve) {
    try {
      wx.openSetting({
        success: function (r) { resolve(!!(r && r.authSetting && r.authSetting[scope])); },
        fail: function () { resolve(false); }
      });
    } catch (e) { resolve(false); }
  });
}

// 隐私协议授权（基础库 2.32.3+ 才有）。老基础库直接跳过，不影响其余逻辑。
function askPrivacy() {
  return new Promise(function (resolve) {
    if (typeof wx.requirePrivacyAuthorize !== 'function') { resolve(false); return; }
    try {
      wx.requirePrivacyAuthorize({
        success: function () { resolve(true); },
        fail: function () { resolve(false); }
      });
    } catch (e) { resolve(false); }
  });
}

/**
 * 确保拿到相册写入权限。
 * @returns {Promise<boolean>} true = 已授权（或本来就已授权）
 */
async function ensureScope() {
  const setting = await getAuthSetting();
  const v = setting[ALBUM_SCOPE];
  if (v === true) return true;                 // 已授权
  if (v === false) {
    // 已明确拒绝过：再调 authorize 也不会弹窗，唯一出路是引导去设置页
    const r = await modal.confirm({
      title: '需要相册权限',
      content: '保存图片需要你允许「添加到相册」。点「去设置」打开开关后即可保存。',
      confirmText: '去设置',
      cancelText: '取消'
    });
    if (!r.ok) return false;
    return await openSettingFor(ALBUM_SCOPE);
  }
  // 从未询问过：直接 authorize，会弹系统授权框
  return await authorizeScope(ALBUM_SCOPE);
}

/* ---------- 第三阶段：保存 ---------- */

function saveOnce(filePath) {
  return new Promise(function (resolve) {
    try {
      wx.saveImageToPhotosAlbum({
        filePath: filePath,
        success: function () { resolve({ ok: true, errMsg: '' }); },
        fail: function (e) {
          resolve({ ok: false, errMsg: String((e && e.errMsg) || e || '保存到相册失败') });
        }
      });
    } catch (e) {
      resolve({ ok: false, errMsg: '保存调用异常：' + String((e && e.message) || e) });
    }
  });
}

/**
 * 保存一张图片到相册。图片地址可以是云存储 fileID / http(s) 网址 / 本地路径。
 * @param {string} src
 * @returns {Promise<{ok:boolean, kind:string, errMsg:string}>} errMsg 已是「人话」，可直接上界面
 */
async function saveImage(src) {
  const s = String(src == null ? '' : src).trim();
  if (!s) return { ok: false, kind: 'empty', errMsg: '没有可保存的图片' };

  // 1) 落本地：saveImageToPhotosAlbum 不接受 cloud:// 与网络地址
  const local = await ensureLocal(s);
  if (!local.ok) {
    // 🚨 这里也必须过一层 friendly：下载阶段的原始报错（如 url not in domain list）
    //    直接当文案返回，用户只会看到一句英文黑话 —— 边界上一次踩过（harness 场景 7 抓到的）
    const k = classify(local.errMsg);
    return { ok: false, kind: k, errMsg: friendly(k, local.errMsg) };
  }

  let last = '';
  let kind = 'other';
  let note = '';   // 过程中的关键结论（如「去设置页也没打开」），必须跟着最终原因一起带出去
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    if (RETRY_DELAYS[i]) await sleep(RETRY_DELAYS[i]);
    const r = await saveOnce(local.path);
    if (r.ok) return { ok: true, kind: 'ok', errMsg: '' };
    last = r.errMsg;
    kind = classify(last);

    // 配置问题：重试与授权都救不了，立刻收手，别让用户白等
    if (kind === 'scope' || kind === 'system' || kind === 'domain') {
      return { ok: false, kind: kind, errMsg: friendly(kind, last) };
    }
    if (kind === 'cancel') return { ok: false, kind: 'cancel', errMsg: friendly('cancel', last) };

    // 只在第一次失败时做权限流程：先弹隐私协议（若未同意），再走授权 / 设置页
    if (i === 0 && kind === 'denied') {
      await askPrivacy();
      const granted = await ensureScope();
      if (granted) {
        const r2 = await saveOnce(local.path);
        if (r2.ok) return { ok: true, kind: 'ok', errMsg: '' };
        last = r2.errMsg;
        kind = classify(last);
        if (kind === 'scope' || kind === 'system' || kind === 'domain') {
          return { ok: false, kind: kind, errMsg: friendly(kind, last) };
        }
      } else {
        // 不能只改 last：后续重试会覆盖掉「权限没给」这个关键结论
        note = '（未能获得相册权限）';
      }
    }
  }
  return { ok: false, kind: kind, errMsg: friendly(kind, last) + note };
}

module.exports = {
  saveImage, ensureLocal, classify, friendly,
  SCOPE_HINT, SYSTEM_HINT, DENIED_HINT, DOMAIN_HINT
};
