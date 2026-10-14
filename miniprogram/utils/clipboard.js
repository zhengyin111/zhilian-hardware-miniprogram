// utils/clipboard.js
// 剪贴板写入的统一入口。
//
// 🚨 为什么需要这一层：`wx.setClipboardData` 是微信的**隐私接口**，真机上会「无理由失败」，
//    直接在页面里裸调用，表现就是用户点「复制」→ 只弹一句失败 → 像点了没反应。
//    已知失败分三类，各自救法不同：
//
//    1) 【后台未声明 scope】errMsg 形如
//       "setClipboardData:fail api scope is not declared in the privacy agreement"
//       这是**开发者配置问题**，不是用户拒绝，也不是网络问题：
//       mp 后台《用户隐私保护指引》里没勾「剪贴板」。此时**重试一万次也没用**，
//       弹授权框也没用（指引里没这个 scope，授权弹窗里根本不会出现剪贴板一项）。
//       → 救法：立即停止重试并明确告诉管理员去哪勾；同时记住这个结论，
//         短时间内后续复制**直接走兜底**，别再让用户白等 1 秒又吃一个失败 toast。
//    2) 【用户未同意隐私协议】errMsg 含 privacy / auth deny。
//       → 救法：wx.requirePrivacyAuthorize 弹授权，同意后立刻重写一次。
//    3) 【瞬时失败】页面重绘、刚切回前台、键盘动画中 → 间隔 260/700ms 重试即可。
//
//    另外还有一条顺序铁律：调用前**不要**为了显示文本先 setData —— 那次重绘可能打断
//    原生写入。页面侧遵守，本函数在确认失败后才写 showCopy/copyText。
//
// 三条都不通才返回失败，由页面弹出「已自动全选」的兜底浮层 —— 手动复制只作最后手段。

// 重试节奏：首次立即，之后递增间隔（给原生层一点喘息时间）
const RETRY_DELAYS = [0, 260, 700];

// 管理员看得懂的修复指引（浮层里直接摊开，省得再来回问一次「那要怎么办」）
const SCOPE_HINT = '小程序后台未声明「剪贴板」：mp 后台 → 设置 → 服务内容声明 → 用户隐私保护指引 → 编辑，勾选「剪贴板」并提交';

// 「后台未声明 scope」这个结论的记忆时长。
// 🚨 **只用内存变量，绝不写 storage**：管理员很可能在两三次失败后就去后台配好了。
//    若持久化到本地，配好之后仍会被判定「未声明」，那就变成修好了也用不了。
//    进程级记忆的含义正是「本次启动内不重复白跑，重新冷启动小程序即自动重新探测」，
//    加上浮层「再试一次」的 force 通道，配好后最多等一次冷启动（或点一下）就能用。
const SCOPE_MISSING_TTL = 10 * 60 * 1000;
let scopeMissingAt = 0;

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

/**
 * 失败原因归类。不同 kind 的救法完全不同，页面也据此显示不同文案。
 * - 'scope'  ：后台隐私指引未声明 → 只能改配置，重试无用
 * - 'denied' ：用户拒绝 / 未同意隐私协议 → 弹授权还有救
 * - 'other'  ：瞬时或未知 → 重试还有救
 */
function classify(msg) {
  const m = String(msg || '');
  if (/scope is not declared|privacy agreement|未声明|not declared/i.test(m)) return 'scope';
  if (/privacy|auth|deny|denied|permission/i.test(m)) return 'denied';
  return 'other';
}

// 单次写入。setClipboardData 是回调式接口，统一包成 Promise，
// 并且**同步抛异常也要接住**（老基础库在某些机型上会直接 throw）。
function writeOnce(text) {
  return new Promise(function (resolve) {
    try {
      wx.setClipboardData({
        data: text,
        success: function () { resolve({ ok: true, errMsg: '' }); },
        fail: function (e) {
          resolve({ ok: false, errMsg: String((e && e.errMsg) || e || '剪贴板写入失败') });
        }
      });
    } catch (e) {
      resolve({ ok: false, errMsg: '剪贴板调用异常：' + String((e && e.message) || e) });
    }
  });
}

// 隐私授权弹窗（基础库 2.32.3+ 才有）。老基础库直接跳过，不影响其余重试。
function askPrivacy() {
  return new Promise(function (resolve) {
    if (typeof wx.requirePrivacyAuthorize !== 'function') { resolve(false); return; }
    try {
      wx.requirePrivacyAuthorize({
        success: () => resolve(true),
        // 用户拒绝 / 老基础库没有这个接口：两种都不是异常，静默继续走重试，不打扰用户
        fail: () => resolve(false)
      });
    } catch (e) {
      resolve(false);
    }
  });
}

// 记忆「后台未声明」这个结论（进程内 + 带时间戳，过期后自动重新尝试）
function markScopeMissing() { scopeMissingAt = Date.now(); }
function scopeMissingFresh() {
  return !!scopeMissingAt && (Date.now() - scopeMissingAt) < SCOPE_MISSING_TTL;
}
function clearScopeMissing() { scopeMissingAt = 0; }

/**
 * 写入剪贴板，失败按类别处理。
 * @param {string} text 待复制文本
 * @param {{force?:boolean}} [opts] force=true 忽略「后台未声明」的记忆，强制重试一次
 * @returns {Promise<{ok:boolean, errMsg:string, kind:string, tries:number}>}
 */
async function copy(text, opts) {
  const t = String(text == null ? '' : text);
  if (!t.trim()) return { ok: false, errMsg: '内容为空', kind: 'empty', tries: 0 };

  const force = !!(opts && opts.force);

  // 已经确认过是「后台没声明」且还在记忆期内：不再白跑重试，直接给结论。
  // 浮层的「再试一次」会带 force，管理员在后台配置好后点它就能立刻验证。
  if (!force && scopeMissingFresh()) {
    return { ok: false, errMsg: SCOPE_HINT, kind: 'scope', tries: 0 };
  }

  let last = '';
  let lastKind = 'other';
  let note = '';   // 过程中的关键结论（如用户拒绝了授权），要跟着最后的原因一起带出去
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    if (RETRY_DELAYS[i]) await sleep(RETRY_DELAYS[i]);
    const r = await writeOnce(t);
    if (r.ok) {
      // 成功了就说明配置已经修好，把旧结论清掉，别让记忆污染后续调用
      clearScopeMissing();
      return { ok: true, errMsg: '', kind: 'ok', tries: i + 1 };
    }
    last = r.errMsg;
    lastKind = classify(last);

    // 后台没声明：配置问题，重试与授权都救不了 —— 立刻收手，别让用户白等
    if (lastKind === 'scope') {
      markScopeMissing();
      return { ok: false, errMsg: SCOPE_HINT, kind: 'scope', tries: i + 1 };
    }

    // 只在第一次失败且像是「用户未同意」时弹授权：同意后马上再写一次
    if (i === 0 && lastKind === 'denied') {
      const granted = await askPrivacy();
      if (granted) {
        const r2 = await writeOnce(t);
        if (r2.ok) { clearScopeMissing(); return { ok: true, errMsg: '', kind: 'ok', tries: i + 2 }; }
        last = r2.errMsg;
        lastKind = classify(last);
        if (lastKind === 'scope') {
          markScopeMissing();
          return { ok: false, errMsg: SCOPE_HINT, kind: 'scope', tries: i + 2 };
        }
      } else {
        // 不能只改 last：后续重试会把结论覆盖掉，用户拒绝这个关键事实就丢了
        note = '（隐私授权未通过）';
      }
    }
  }
  return { ok: false, errMsg: last + note, kind: lastKind, tries: RETRY_DELAYS.length };
}

/** 给页面用的修复提示文案（kind === 'scope' 时显示在兜底浮层上） */
function fixHint(kind) {
  if (kind === 'scope') return SCOPE_HINT;
  if (kind === 'denied') return '请在弹出的隐私授权里点「同意」';
  return '';
}

/**
 * 页面级复制：成功弹 toast；彻底失败才让页面弹「已自动全选」的兜底浮层。
 * ⚠️ 约定：调用前页面**不要**为了显示文本而先 setData —— 视图重绘可能打断原生写入。
 *    本函数在确认失败后才写 showCopy/copyText，正常路径一次 setData 都不产生。
 *
 * @param {Page} page 页面实例
 * @param {string} text 待复制文本
 * @param {string} [okTitle] 成功提示（≤7 字）
 * @returns {Promise<boolean>}
 */
async function copyOnPage(page, text, okTitle) {
  const t = String(text == null ? '' : text).trim();
  if (!t) {
    wx.showToast({ title: '没有可复制的内容', icon: 'none' });
    return false;
  }
  const r = await copy(t);
  if (r.ok) {
    // 成功路径：顺手把上一次的失败浮层收掉（如果有），不留残余状态
    if (page.data && page.data.showCopy) page.setData({ showCopy: false, copyErr: '', copyFix: '' });
    wx.showToast({ title: okTitle || '已复制', icon: 'none' });
    return true;
  }
  // 失败：把文本摊开并**自动全选**，用户长按一下就能复制（手动只作最后手段）
  page.setData({
    showCopy: true,
    copyText: t,
    copyLen: t.length,
    copyFocus: true,
    copyErr: r.errMsg || '',
    copyFix: fixHint(r.kind)
  });
  wx.showToast({ title: r.kind === 'scope' ? '未声明剪贴板，请长按复制' : '复制失败，可长按下方文字', icon: 'none' });
  return false;
}

/** 兜底浮层里的「再试一次」：页面把 retryCopy 直接指向这里即可。强制重试，用于验证后台是否已配好 */
async function retryOnPage(page) {
  const t = (page.data && page.data.copyText) || '';
  if (!t) return;
  const r = await copy(t, { force: true });
  if (r.ok) {
    page.setData({ showCopy: false, copyErr: '', copyFix: '' });
    wx.showToast({ title: '已复制', icon: 'none' });
    return;
  }
  page.setData({ copyErr: r.errMsg || '', copyFix: fixHint(r.kind) });
  wx.showToast({ title: r.kind === 'scope' ? '仍未声明，请长按复制' : '仍失败，请长按下方复制', icon: 'none' });
}

/**
 * 轻量复制（无兜底浮层的页面用）：成功 toast，失败给**看得懂的原因**而不是一句「失败」。
 * 用于诊断日志、客户信息这类「复制失败也不至于卡住流程」的场景。
 */
async function copySimple(text, okTitle) {
  const t = String(text == null ? '' : text).trim();
  if (!t) { wx.showToast({ title: '没有可复制的内容', icon: 'none' }); return false; }
  const r = await copy(t);
  if (r.ok) { wx.showToast({ title: okTitle || '已复制', icon: 'none' }); return true; }
  wx.showToast({ title: r.kind === 'scope' ? '未声明剪贴板，去后台勾选' : '复制失败，请重试', icon: 'none', duration: 2500 });
  console.warn('[clipboard]', r.kind, r.errMsg);
  return false;
}

module.exports = {
  copy, copyOnPage, retryOnPage, copySimple,
  classify, fixHint, SCOPE_HINT,
  // 供「重新检测」使用（如设置页放个按钮）；正常路径不需要手动调，冷启动会自动重置
  clearScopeMissing
};
