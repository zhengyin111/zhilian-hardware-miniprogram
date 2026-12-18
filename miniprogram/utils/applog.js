// utils/applog.js —— 运行时日志环形缓冲（v1.5.88）
// 「我的 → 提交日志」把最近运行日志一键提交到云端，再由云端直接推送到企业微信群，帮助发现 BUG。
// 设计：只在内存留最近 80 条（上限），落 storage 做跨启动保留；单条截断 300 字并脱敏 key/token。
// 不记录用户输入内容 / 手机号；只记录 console 输出、App 未捕获异常、云函数调用失败。
const KEY = 'appRuntimeLogs';
const MAX = 80;
const MAX_LEN = 300;

let buf = [];
let installed = false;
let persistTimer = null;

function pad(n, w) { return String(n).padStart(w || 2, '0'); }

function nowText() {
  const d = new Date();
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
}

// 脱敏：企微 Webhook key、常见密钥 / 口令参数值一律打码，避免日志推到群里泄漏
function sanitize(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/key=([A-Za-z0-9-]{6,})/gi, 'key=***');
  t = t.replace(/(token|secret|password|passwd|pwd|code)=([^&\s"'<>]+)/gi, '$1=***');
  t = t.replace(/[\r\n\t]+/g, ' ');
  if (t.length > MAX_LEN) t = t.slice(0, MAX_LEN) + '…';
  return t;
}

function fmtArg(a) {
  if (a == null) return '';
  if (typeof a === 'string') return a;
  if (a instanceof Error) return (a.message || 'Error') + (a.stack ? ' @' + String(a.stack).split('\n')[1] : '');
  if (typeof a === 'object') {
    try { return JSON.stringify(a); } catch (e) { return String(a); }
  }
  return String(a);
}

function load() {
  if (buf.length) return;
  try {
    const a = wx.getStorageSync(KEY);
    if (Array.isArray(a)) buf = a.slice(-MAX);
  } catch (e) { /* 读不到就空缓冲 */ }
}

function persist() {
  if (persistTimer) return;
  persistTimer = setTimeout(function () {
    persistTimer = null;
    try { wx.setStorageSync(KEY, buf.slice(-MAX)); } catch (e) { /* 存储满等忽略 */ }
  }, 350);
}

function push(level, tag, args) {
  let msg = '';
  try {
    msg = (args || []).map(fmtArg).filter(Boolean).join(' ');
  } catch (e) { msg = ''; }
  const line = nowText() + ' [' + level + ']' + (tag ? '[' + tag + ']' : '') + ' ' + sanitize(msg);
  buf.push(line);
  if (buf.length > MAX) buf = buf.slice(-MAX);
  persist();
}

// 接管 console：把现有各页 console.log / warn / error 自动收进缓冲（原输出照常保留）
function install() {
  load();
  if (installed) return;
  installed = true;
  ['log', 'warn', 'error'].forEach(function (lv) {
    const orig = console[lv];
    if (typeof orig !== 'function') return;
    console[lv] = function () {
      try { push(lv, '', Array.prototype.slice.call(arguments)); } catch (e) { /* 日志失败绝不影响业务 */ }
      return orig.apply(console, arguments);
    };
  });
}

function record(tag, message) {
  load();
  push('event', tag, [message]);
}

function recent(n) {
  load();
  const k = Number(n) || 60;
  return buf.slice(-k);
}

function clear() {
  buf = [];
  try { wx.removeStorageSync(KEY); } catch (e) { /* 忽略 */ }
}

module.exports = { install, record, recent, clear };
