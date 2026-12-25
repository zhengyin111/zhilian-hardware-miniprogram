// cloudfunctions/notifyAdmin/index.js
// 管理员订单通知。两条通道：
//   ① 企业微信群机器人（主力）：零授权、实时、稳定，管理员在企业微信群里直接收到。
//   ② 小程序订阅消息（兜底）：一次性订阅，管理员点一次「开启提醒」只能收一条，
//      之后要再收需重新点一次 —— 商业类目申请不到长期订阅，这是平台限制。
// 配置存于 config 集合的 notify 文档：{ wecomWebhooks:{order,shortage,cert}, wecomWebhook(旧全局兜底), tmplId, miniprogramState, subs }
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const https = require('https');
const urlMod = require('url');

const DOC_ID = 'notify';

// ---------- 配置读写 ----------
// config 集合可能从未创建（没跑过 initData），写入前兜底建集合，
// 否则会报 -502005 collection not exists —— 表现为「点了保存却没存进去」。
async function ensureCollection(name) {
  try {
    await db.createCollection(name);
  } catch (e) {
    const m = String((e && e.message) || e || '');
    if (!/already exist|已存在|exist/i.test(m)) throw e;
  }
}

async function getConfig() {
  try {
    const r = await db.collection('config').doc(DOC_ID).get();
    return r.data || {};
  } catch (e) {
    return {}; // 文档不存在即「未配置」
  }
}

async function saveConfig(patch) {
  await ensureCollection('config');
  // 不能用 doc().update()：文档不存在时云开发**不抛错**，只返回 stats.updated = 0，
  // 结果就是「保存返回成功、其实一行都没写」——正是「保存未生效」的根因。
  // 改为先读再合并后整体 set：文档不存在则创建，存在则整体覆盖，幂等可靠。
  const cur = await getConfig();
  const next = Object.assign({}, cur, patch);
  delete next._id; // 内部字段不参与写入
  await db.collection('config').doc(DOC_ID).set({ data: next });
  return next;
}

// 按通知类型分别取企业微信 Webhook。
// 历史版本只有一个全局 wecomWebhook；为向后兼容：某类型未单独配置时回落到旧全局值，
// 一旦在设置页显式保存过（含清空为 ''），该类型即以自身值为准（'' = 关闭该类型通知）。
// 类型：
//   order    —— 订单消息（ERP 开单成功 / 取消订单），由 erpApi 推送
//   shortage —— 缺货告警
//   cert     —— 工程商认证待审核
//   customer —— 客户自助下单即时提醒（由 createOrder 推送），与 order 完全独立配置
function getWecomWebhooks(cfg) {
  const legacy = (cfg && cfg.wecomWebhook) || '';
  const w = (cfg && cfg.wecomWebhooks) || {};
  const pick = (v) => (v != null ? String(v).trim() : legacy);
  return {
    order: pick(w.order),
    shortage: pick(w.shortage),
    cert: pick(w.cert),
    customer: pick(w.customer),
    // log（v1.5.88）：所有人在「我的 → 提交日志」提交的运行日志，直接推到该 Webhook
    log: pick(w.log)
  };
}

// ---------- HTTP ----------
function postJson(urlStr, body) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new urlMod.URL(urlStr);
    } catch (e) {
      return reject(new Error('Webhook 地址格式不正确：' + urlStr));
    }
    if (u.protocol !== 'https:') return reject(new Error('Webhook 必须是 https 地址'));
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 8000
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('推送超时（8 秒），请检查云环境出网是否被限制')));
    req.write(payload);
    req.end();
  });
}

// 企业微信机器人推送（markdown）。返回 { ok, msg }
async function pushWecom(webhook, content) {
  const raw = await postJson(webhook, { msgtype: 'markdown', markdown: { content: content } });
  let j = null;
  try { j = JSON.parse(raw); } catch (e) { /* 非 JSON，按原文报错 */ }
  if (!j) return { ok: false, msg: '企微返回异常：' + String(raw).slice(0, 200) };
  if (j.errcode === 0) return { ok: true, msg: 'ok' };
  // 常见错误：93000 webhook 失效 / 机器人被移除；45009 接口调用超过频率限制
  const tips = {
    93000: '消息推送地址已失效，或机器人被移出群聊，请在群里重新添加并更新地址',
    45009: '推送过于频繁（企业微信限制每分钟 20 条）',
    40058: '请求参数不合法，请检查 Webhook 地址是否完整'
  };
  return { ok: false, msg: (tips[j.errcode] || j.errmsg || '未知错误') + '（errcode ' + j.errcode + '）' };
}

// ---------- 订阅消息 ----------
function clip(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// 按关键词语义给模板字段填值。模板结构从「我的模板」实时读取，
// 免去管理员手工维护字段映射；不同模板的字段类型/数量各不相同。
function pickValue(name, p) {
  const n = String(name || '');
  if (/订单号|单号|编号/.test(n)) return clip(p.orderNo, 32);
  if (/金额|价格|费用|总价/.test(n)) return clip(p.totalNum, 32);
  if (/时间|日期/.test(n)) return clip(p.timeText, 32);
  if (/客户|公司|姓名|下单人|联系人|用户/.test(n)) return clip(p.customer, 20);
  if (/商品|名称|内容|摘要|详情/.test(n)) return clip(p.goods, 20);
  if (/备注|说明/.test(n)) return clip(p.remark, 20);
  return clip(p.fallback, 20); // thing 类型上限 20 字符，兜底按最短来
}

async function buildMsgData(tmplId, p) {
  const r = await cloud.openapi.subscribeMessage.getTemplateList({});
  const list = (r && r.data) || [];
  const t = list.filter((x) => x.priTmplId === tmplId)[0];
  if (!t) throw new Error('模板不在本小程序的「我的模板」列表中：' + tmplId);
  const data = {};
  (t.keywordList || []).forEach((k) => {
    const key = String(k.rule || 'thing') + String(k.kid);
    data[key] = { value: pickValue(k.name, p) };
  });
  return data;
}

async function sendSubscribe(openid, cfg, p, page) {
  const data = await buildMsgData(cfg.tmplId, p);
  const r = await cloud.openapi.subscribeMessage.send({
    touser: openid,
    templateId: cfg.tmplId,
    page: page || 'pages/order/list?admin=1',
    miniprogramState: cfg.miniprogramState || 'trial',
    lang: 'zh_CN',
    data: data
  });
  return r;
}

// ---------- 管理员名单 ----------
async function listAdminOpenids() {
  const out = {};
  // v1.5.105：adminWhitelist 白名单机制退役，管理员名单只认 users.role==='admin'
  try {
    const us = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(100).get();
    us.data.forEach((u) => { if (u._openid) out[u._openid] = true; });
  } catch (e) { /* 忽略 */ }
  return Object.keys(out);
}

// ---------- 内容组装 ----------
// 统一按北京时间（Asia/Shanghai, GMT+8）渲染，避免云函数运行时时区（常为 UTC）导致偏移 8 小时。
// getTime()/getUTC* 均为绝对时区无关：把时刻 +8h 后按 UTC 字段读出，即北京时间，与运行时时区无关。
function fmtTime(d) {
  const dt = (d instanceof Date) ? d : new Date(d);
  if (isNaN(dt.getTime())) return '';
  const b = new Date(dt.getTime() + 8 * 3600000);
  const p2 = (n) => String(n).padStart(2, '0');
  return b.getUTCFullYear() + '-' + p2(b.getUTCMonth() + 1) + '-' + p2(b.getUTCDate()) +
    ' ' + p2(b.getUTCHours()) + ':' + p2(b.getUTCMinutes());
}

async function buildPayload(orderId, fallbackOrderNo) {
  const p = {
    orderNo: fallbackOrderNo || '',
    totalNum: '0.00',
    totalText: '¥0.00',
    timeText: fmtTime(new Date()),
    customer: '未填写',
    goods: '见订单详情',
    goodsLines: [],
    remark: '',
    fallback: '您有一笔新订单'
  };
  try {
    const o = await db.collection('orders').doc(orderId).get();
    const od = o.data || {};
    p.orderNo = od.orderNo || p.orderNo;
    const total = Number(od.total || 0);
    p.totalNum = total.toFixed(2);
    p.totalText = '¥' + total.toFixed(2);
    if (od.createdAt) p.timeText = fmtTime(new Date(od.createdAt));
    const items = od.items || [];
    if (items.length) {
      // 需求③：商品型号及数量完整展示，不做截断
      // 🚨 2026-11-02：企微 markdown 改为「每型号一行」（goodsLines），订阅消息仍用单行摘要 p.goods（限 20 字）
      p.goodsLines = items.map((i) => (i.model || '商品') + ' ×' + (i.quantity || 1));
      p.goods = p.goodsLines.join('、');
    }
    // 订单备注（需求①：推送一并带出备注）
    p.remark = String(od.remark || '');
    // 客户名（需求②）：统一抓 ERP 客户名，不用微信昵称。优先级：
    //   ① 代客单 forCustomer.erpName（开单时从客户档案/erpCustomers 快照）
    //   ② 普通单 erpCustomers[_openid].erpName（openid → ERP 客户映射）
    //   ③ 回落 users 资料（公司/姓名/昵称）——没绑 ERP 的客户只能给到这个
    let resolved = false;
    if (od.forCustomer && od.forCustomer.erpName) {
      p.customer = od.forCustomer.erpName;
      resolved = true;
    } else if (od._openid) {
      try {
        const em = await db.collection('erpCustomers').where({ _openid: od._openid }).get();
        const erpName = (em.data || [])[0] && (em.data[0].erpName || '');
        if (erpName) {
          p.customer = erpName;
          resolved = true;
        }
      } catch (e) { /* 忽略 */ }
    }
    if (!resolved && od._openid) {
      try {
        const u = await db.collection('users').where({ _openid: od._openid }).get();
        const uu = (u.data || [])[0] || {};
        p.customer = uu.company || uu.realName || (uu.userInfo && uu.userInfo.nickName) || '未填写资料';
      } catch (e) { /* 忽略 */ }
    }
  } catch (e) {
    p.remark = '订单信息读取失败：' + (e && e.message ? e.message : e);
  }
  return p;
}

// 新订单推送（企业微信 markdown）。需求③：不显示金额、不显示结尾「请进入小程序…」引导行；
// 备注有内容时追加「备注」行。需求②：客户在第一列、订单号第二列。
function buildOrderMarkdown(p) {
  const lines = [
    '### 🔔 新订单待处理',
    '> 客户：<font color="info">' + p.customer + '</font>',
    '> 订单号：<font color="info">' + p.orderNo + '</font>',
    '> 商品明细：'
  ];
  (p.goodsLines && p.goodsLines.length ? p.goodsLines : [p.goods]).forEach(function (g) { lines.push('> ' + g); });
  if (p.remark) lines.push('> 备注：' + p.remark);
  lines.push('> 下单时间：' + p.timeText);
  return lines.join('\n');
}

// 取消订单推送（需求⑤）：订单已删除，快照由 deleteOrder 传入，不读库。需求②：客户第一列、订单号第二列。
function buildCancelMarkdown(p) {
  const lines = [
    '### 🚫 订单已取消',
    '> 客户：<font color="info">' + p.customer + '</font>',
    '> 订单号：<font color="info">' + p.orderNo + '</font>',
    '> 商品明细：'
  ];
  (p.goodsLines && p.goodsLines.length ? p.goodsLines : [p.goods]).forEach(function (g) { lines.push('> ' + g); });
  if (p.remark) lines.push('> 备注：' + p.remark);
  lines.push('> 取消时间：' + p.timeText);
  return lines.join('\n');
}

// 工程商认证待审核推送：用户在小程序发起认证后，管理员需在「客户管理」后台审核。
// 走企微 + 微信订阅双通道（与订单推送同机制），尽力而为，任一通道失败不影响认证提交。
// event.cert = { company, name, phone, remark, appliedAt }
function buildCertPayload(cert) {
  // p.customer 同时作为订阅消息「客户/公司/姓名」字段的兜底取值；markdown 用 certCompany/certName/certPhone 精确展示
  return {
    orderNo: '',
    customer: clip(cert.company || cert.name || '认证用户', 20),
    goods: '工程商认证审核',
    remark: clip(cert.remark || '', 20),
    timeText: fmtTime(new Date(cert.appliedAt || Date.now())),
    fallback: '新工程商认证待审核',
    certCompany: clip(cert.company || '未填写', 30),
    certName: clip(cert.name || '未填写', 20),
    certPhone: clip(cert.phone || '未填写', 20)
  };
}

function buildCertMarkdown(p) {
  const lines = [
    '### 🔔 新工程商认证待审核',
    '> 公司：<font color="info">' + p.certCompany + '</font>',
    '> 姓名：<font color="info">' + p.certName + '</font>',
    '> 电话：' + p.certPhone,
    '> 提交时间：' + p.timeText
  ];
  if (p.remark) lines.push('> 备注：' + p.remark);
  lines.push('> 请到「客户管理 → 待认证」审核');
  return lines.join('\n');
}

// ---------- 客户自助下单提醒（2026-11-02） ----------
// 客户自己下的单（createdByAdmin=false）落库后即时推送，提醒管理员「有客户下单了，请尽快开单到 ERP」。
// 区别于 pushOrder（订单真正开进 ERP 后才推的「新订单待处理」）——这里是「下单动作」本身的即时提醒。
// 不同于代客单：代客单是管理员自己操作的，不需要催「请尽快开单」，故不在该场景触发。
async function buildCustomerOrderPayload(orderId) {
  const p = {
    orderNo: '',
    customer: '未填写',
    contact: '',          // 联系人 + 电话（拼成一行）
    goodsLines: [],
    goods: '见订单详情',   // 订阅消息「商品」字段用单行摘要（限 20 字）
    remark: '',
    timeText: fmtTime(new Date()),
    fallback: '有客户下单了，请尽快开单到 ERP'
  };
  try {
    const o = await db.collection('orders').doc(orderId).get();
    const od = o.data || {};
    p.orderNo = od.orderNo || '';
    if (od.createdAt) p.timeText = fmtTime(new Date(od.createdAt));
    const items = od.items || [];
    if (items.length) {
      p.goodsLines = items.map((i) => (i.model || '商品') + ' ×' + (i.quantity || 1));
      p.goods = p.goodsLines.join('、');
    }
    p.remark = String(od.remark || '');
    // 客户信息：优先 forCustomer（代客单快照）/ shipTo（自助单收货人），回落到 users 资料
    const cust = od.forCustomer || null;
    let resolved = false;
    if (cust && cust.erpName) { p.customer = cust.erpName; resolved = true; }
    else if (cust && (cust.company || cust.name)) { p.customer = cust.company || cust.name; resolved = true; }
    const contactSrc = cust || od.shipTo || null;
    if (contactSrc) {
      p.contact = [contactSrc.name || '', contactSrc.phone || ''].filter(Boolean).join(' ').trim();
    }
    if (!resolved && od._openid) {
      try {
        const u = await db.collection('users').where({ _openid: od._openid }).get();
        const uu = (u.data || [])[0] || {};
        p.customer = uu.company || uu.realName || (uu.userInfo && uu.userInfo.nickName) || '未填写资料';
        if (!p.contact) p.contact = [uu.realName || (uu.userInfo && uu.userInfo.nickName) || '', uu.phone || ''].filter(Boolean).join(' ').trim();
      } catch (e) { /* 忽略 */ }
    }
  } catch (e) {
    p.remark = '订单信息读取失败：' + ((e && e.message) || e);
  }
  return p;
}

function buildCustomerOrderMarkdown(p) {
  const lines = [
    '### 📥 有客户下单了，请尽快开单到 ERP',
    '> 客户：<font color="info">' + p.customer + '</font>'
  ];
  if (p.contact) lines.push('> 联系人：' + p.contact);
  lines.push('> 订单号：<font color="info">' + p.orderNo + '</font>');
  lines.push('> 下单时间：' + p.timeText);
  lines.push('> 商品明细：');
  (p.goodsLines && p.goodsLines.length ? p.goodsLines : [p.goods]).forEach(function (g) { lines.push('> ' + g); });
  if (p.remark) lines.push('> 备注：' + p.remark);
  lines.push('> 请到「订单管理 → 待开单」开单到 ERP（系统将自动尝试开单，如失败请手动处理）');
  return lines.join('\n');
}

// ---------- 主入口 ----------
// v1.6.59：通知设置只开放给超级管理员（与前端 isStrictSuper 同口径）。
// 严格口径：只认登记在册超管（config/platformSuper.openids 或 users.isSuper===true），
// 不把公司管理员 / 平台管理员公司员工 / 普通 role==='admin' 兜底算超管。
async function isVerifiedSuperOwner(openid) {
  if (!openid) return false;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(openid) >= 0) return true;
  } catch (e) { /* 名单未配 */ }
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ isSuper: true }).get(),
      db.collection('users').where({ openid: openid }).field({ isSuper: true }).get()
    ]);
    const hit = (arr) => (arr || []).some(function (u) { return u && u.isSuper === true; });
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }
}
exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const action = event.action || 'get';
  const cfg = await getConfig();

  // 超管校验（pushOrder / pushCert 等由其他云函数内部调用，不经过这里）
  async function requireAdmin() {
    if (!(await isVerifiedSuperOwner(OPENID))) throw new Error('无权限：仅超级管理员可操作通知设置');
  }

  // ---------- 用户提交日志（v1.5.114：合并原问题反馈）----------
  // 所有人的「通用设置 → 提交运行日志」都会带最近运行日志进来；用户可同时写问题说明、传截图。
  // 日志 + 说明 + 截图走同一条消息推到企微「用户日志推送」群，有说明/截图时另落 feedback 集合。
  // 不校验管理员身份（普通用户/访客都能提交）；只做长度与频率保护。
  const logThrottle = global.__notifyLogThrottle || (global.__notifyLogThrottle = {});
  if (action === 'submitLog') {
    const wh = getWecomWebhooks(cfg);
    if (!wh.log) {
      return { success: false, errMsg: '未配置日志推送链接：请管理员到「我的 → 通知设置 → 用户日志推送」粘贴企业微信 Webhook' };
    }
    const now = Date.now();
    if (logThrottle[OPENID] && now - logThrottle[OPENID] < 8000) {
      return { success: false, errMsg: '提交太频繁，请稍等几秒再试' };
    }
    const rawLogs = Array.isArray(event.logs) ? event.logs.slice(-80) : [];
    if (!rawLogs.length) return { success: false, errMsg: '没有可提交的日志' };
    const text = clip(String(event.text || '').trim(), 800);
    const images = (Array.isArray(event.images) ? event.images : [])
      .filter((s) => typeof s === 'string' && s.indexOf('cloud://') === 0).slice(0, 4);
    const ctx = (event.ctx && typeof event.ctx === 'object') ? event.ctx : {};
    const logLines = rawLogs.map(function (s) {
      return '> ' + clip(String(s == null ? '' : s).replace(/[\r\n]+/g, ' '), 260);
    });
    // 企微 markdown 上限 4096 字节：日志段按字节从最新往前保留，超出截断
    let keep = [];
    let used = 0;
    for (let i = logLines.length - 1; i >= 0; i--) {
      const b = Buffer.byteLength(logLines[i], 'utf8') + 1;
      if (b > 3000 - used) break;
      keep.unshift(logLines[i]);
      used += b;
    }
    const truncated = keep.length < logLines.length;
    const who = [ctx.nick, ctx.role, ctx.company].filter(Boolean).join(' · ');
    const device = [
      ctx.model || '',
      ctx.system || '',
      ctx.SDKVersion ? '基础库 ' + ctx.SDKVersion : '',
      ctx.wxVersion ? '微信 ' + ctx.wxVersion : ''
    ].filter(Boolean).join(' / ');
    const lines = [
      '### 🐞 用户日志反馈',
      '> 用户：<font color="info">' + clip(who || '未填写资料', 70) + '</font>',
      '> openid：' + OPENID,
      '> 页面：' + clip(ctx.route || '未知', 80),
      '> 设备：' + clip(device || '未知', 90),
      '> 时间：' + fmtTime(new Date()),
      '> 最近日志（' + keep.length + ' 条' + (truncated ? '，已截断较早部分' : '') + '）：'
    ];
    if (keep.length) keep.forEach(function (x) { lines.push(x); });
    else lines.push('> （暂无日志）');
    let saved = false;
    if (text || images.length) {
      lines.push('', '**问题说明：**', text || '（未填写文字，见截图）');
      if (images.length) lines.push('\n📎 截图 ' + images.length + ' 张（feedback 集合可查 fileID）：\n' + images.map((s) => '- ' + s).join('\n'));
      try {
        try { await db.createCollection('feedback'); } catch (e) { /* 已存在则忽略 */ }
        await db.collection('feedback').add({
          data: {
            _openid: OPENID, text: text, images: images, logs: rawLogs.slice(-80),
            route: clip(String(ctx.route || ''), 80), createdAt: db.serverDate()
          }
        });
        saved = true;
      } catch (e) { /* 落库失败不挡推送：企微里至少有日志和文字 */ }
    }
    try {
      const r = await pushWecom(wh.log, lines.join('\n'));
      if (!r.ok) return { success: false, errMsg: r.msg };
      logThrottle[OPENID] = now;
      return { success: true, sent: keep.length, saved: saved, pushed: true };
    } catch (e) {
      return { success: false, errMsg: '日志推送异常：' + ((e && e.message) || String(e)) };
    }
  }

  // ---------- 用户问题反馈（v1.5.111：通用设置 → 发给开发者）----------
  // 文字 + 最多 4 张截图（云存储 fileID）。反馈落库（feedback 集合）+ 推企微提醒，
  // 不校验身份（所有用户可提交）；频率保护同 submitLog。
  const fbThrottle = global.__notifyFbThrottle || (global.__notifyFbThrottle = {});
  if (action === 'submitFeedback') {
    const wh = getWecomWebhooks(cfg);
    const text = clip(String(event.text || '').trim(), 800);
    const images = (Array.isArray(event.images) ? event.images : [])
      .filter((s) => typeof s === 'string' && s.indexOf('cloud://') === 0).slice(0, 4);
    if (!text && !images.length) return { success: false, errMsg: '写点问题说明或加一张截图再发' };
    const now = Date.now();
    if (fbThrottle[OPENID] && now - fbThrottle[OPENID] < 10000) {
      return { success: false, errMsg: '发送太频繁，请稍等几秒再试' };
    }
    try {
      try { await db.createCollection('feedback'); } catch (e) { /* 已存在则忽略 */ }
      await db.collection('feedback').add({
        data: {
          _openid: OPENID, text: text, images: images,
          route: clip(String(event.route || ''), 80),
          createdAt: db.serverDate()
        }
      });
    } catch (e) { /* 落库失败不挡推送：企微里至少有文字 */ }
    const who = [event.nick, event.role, event.company].filter(Boolean).join(' · ');
    const lines = [
      '### 🛠 用户问题反馈',
      '> 用户：<font color="info">' + clip(who || '未填写资料', 70) + '</font>',
      '> openid：' + OPENID,
      '> 页面：' + clip(String(event.route || '未知'), 80),
      '> 时间：' + fmtTime(new Date()),
      '',
      text || '（没有文字说明）'
    ];
    if (images.length) lines.push('\n📎 截图 ' + images.length + ' 张（feedback 集合可查 fileID）：\n' + images.map((s) => '- ' + s).join('\n'));
    if (wh.log) {
      try {
        const r = await pushWecom(wh.log, lines.join('\n'));
        if (!r.ok) return { success: true, saved: true, pushed: false, errMsg: '已保存，但企微推送失败：' + r.msg };
      } catch (e) { /* 推送异常按已保存处理 */ }
    }
    fbThrottle[OPENID] = now;
    return { success: true, saved: true, pushed: !!wh.log };
  }

  // 缺货告警推送：管理员在开单前发现库存不足，主动推到企业微信群。
  // 只走企微（这是"要立刻知道"的运营告警，不是需要用户确认的订阅消息），
  // 但仍逐通道独立 try/catch —— 推送失败绝不能影响开单。
  if (action === 'pushShortage') {
    await requireAdmin();
    const items = Array.isArray(event.shortages) ? event.shortages : [];
    if (!items.length) return { success: false, errMsg: '没有缺货明细可推送' };
    const wh = getWecomWebhooks(cfg);
    if (!wh.shortage) {
      return { success: false, errMsg: '未配置「缺货告警」的企业微信 Webhook（通知设置 → 企业微信「消息推送」→ 缺货告警 里粘贴地址）' };
    }
    const lines = items.map((s, i) => '> ' + (i + 1) + '. ' + (s.model || '-') +
      ' 需 <font color="warning">' + (s.need || 0) + '</font>，' +
      (s.stock === null || s.stock === undefined
        ? '<font color="comment">库存未知</font>'
        : '仅 <font color="warning">' + s.stock + '</font>，缺 <font color="warning">' + (s.missing || 0) + '</font>'));
    const md = [
      '### ⚠️ 缺货告警',
      '> 客户：<font color="info">' + clip(event.customer || '未填写', 30) + '</font>',
      '> 订单号：<font color="info">' + clip(event.orderNo || '-', 32) + '</font>',
      '',
      lines.join('\n'),
      '',
      '开单人已确认发货，请尽快补货。'
    ].join('\n');
    try {
      const r = await pushWecom(wh.shortage, md);
      if (!r.ok) return { success: false, errMsg: r.msg };
      return { success: true, pushed: items.length };
    } catch (e) {
      return { success: false, errMsg: '推送异常：' + ((e && e.message) || String(e)) };
    }
  }

  if (action === 'get') {
    await requireAdmin();
    const subs = cfg.subs || {};
    const wh = getWecomWebhooks(cfg);
    const tail = (s) => s ? String(s).slice(-8) : '';
    return {
      success: true,
      wecomWebhooks: wh,
      wecomSavedMap: { order: !!wh.order, shortage: !!wh.shortage, cert: !!wh.cert, customer: !!wh.customer, log: !!wh.log },
      webhookTailMap: { order: tail(wh.order), shortage: tail(wh.shortage), cert: tail(wh.cert), customer: tail(wh.customer), log: tail(wh.log) },
      tmplId: cfg.tmplId || '',
      tmplSaved: !!cfg.tmplId,
      miniprogramState: cfg.miniprogramState || 'trial',
      myQuota: (subs[OPENID] && subs[OPENID].count) || 0
    };
  }

  if (action === 'save') {
    await requireAdmin();
    const patch = {};
    // 按通知类型分别存 Webhook：合并进 wecomWebhooks 对象，不覆盖未传的类型
    if (event.wecomWebhooks && typeof event.wecomWebhooks === 'object') {
      const cur = (cfg.wecomWebhooks && typeof cfg.wecomWebhooks === 'object') ? cfg.wecomWebhooks : {};
      const next = Object.assign({}, cur);
      ['order', 'shortage', 'cert', 'customer', 'log'].forEach((k) => {
        if (event.wecomWebhooks[k] != null) next[k] = String(event.wecomWebhooks[k]).trim();
      });
      patch.wecomWebhooks = next;
    }
    if (event.tmplId != null) patch.tmplId = String(event.tmplId).trim();
    if (event.miniprogramState != null) patch.miniprogramState = String(event.miniprogramState);
    const after = await saveConfig(patch);
    // 立即回读并返回落库结果，前端可直接判定，不必再依赖二次请求
    const wh = getWecomWebhooks(after);
    const tail = (s) => s ? String(s).slice(-8) : '';
    return {
      success: true,
      savedWecom: { order: !!wh.order, shortage: !!wh.shortage, cert: !!wh.cert, customer: !!wh.customer, log: !!wh.log },
      webhookTailMap: { order: tail(wh.order), shortage: tail(wh.shortage), cert: tail(wh.cert), customer: tail(wh.customer), log: tail(wh.log) },
      tmpl: !!after.tmplId
    };
  }

  // 记录一次订阅授权（前端 requestSubscribeMessage 返回 accept 后调用）
  if (action === 'subscribe') {
    await requireAdmin();
    const subs = Object.assign({}, cfg.subs || {});
    const cur = subs[OPENID] || { count: 0, ts: 0 };
    // 一次性订阅：点一次授权换一条下发额度，累加而不是覆盖
    subs[OPENID] = { count: (cur.count || 0) + 1, ts: Date.now() };
    await saveConfig({ subs: subs });
    return { success: true, quota: subs[OPENID].count };
  }

  if (action === 'test') {
    await requireAdmin();
    const p = await buildPayload(event.orderId || '', '');
    if (!p.orderNo) {
      p.orderNo = 'TEST' + Date.now();
      p.goods = '测试商品 ×1';
      p.remark = '这是一条测试推送';
    }
    // 关键：两条通道各自独立 try/catch，任何一条炸了都不能让整个云函数抛错，
    // 否则前端只能收到一句「云函数调用失败」，看不出到底是哪条通道的问题。
    const wh = getWecomWebhooks(cfg);
    const out = {
      success: true,
      wecomByType: {},
      subscribe: null,
      usedTmplId: cfg.tmplId || ''
    };
    // 按通知类型各发一条测试：每个类型用各自的内容模板，便于确认每条路径都通
    const certTest = buildCertPayload({ company: '测试公司', name: '测试员', phone: '13800000000', remark: '测试', appliedAt: Date.now() });
    const custTestP = {
      customer: '测试公司',
      contact: '测试员 13800000000',
      orderNo: 'TEST' + Date.now(),
      timeText: fmtTime(new Date()),
      goodsLines: ['测试型号A ×2', '测试型号B ×1'],
      remark: '这是一条测试推送'
    };
    const testTypes = [
      { key: 'order', md: '### ✅ 通知配置测试（订单消息）\n' + buildOrderMarkdown(p) },
      { key: 'shortage', md: '### ✅ 通知配置测试（缺货告警）\n> 这是一条测试推送，用于验证「缺货告警」的企业微信 Webhook 是否可用。' },
      { key: 'cert', md: buildCertMarkdown(certTest) },
      { key: 'customer', md: buildCustomerOrderMarkdown(custTestP) },
      { key: 'log', md: '### ✅ 通知配置测试（用户日志推送）\n> 这是一条测试推送，用于验证「用户日志推送」的企业微信 Webhook 是否可用。' }
    ];
    for (const t of testTypes) {
      const hook = wh[t.key];
      if (!hook) {
        out.wecomByType[t.key] = { ok: false, msg: '未配置该类型 Webhook（跳过）' };
        continue;
      }
      try {
        out.wecomByType[t.key] = await pushWecom(hook, t.md);
      } catch (e) {
        out.wecomByType[t.key] = { ok: false, msg: '推送异常：' + ((e && e.message) || String(e)) };
      }
    }

    if (cfg.tmplId && event.alsoSubscribe !== false) {
      const subs = cfg.subs || {};
      const q = (subs[OPENID] && subs[OPENID].count) || 0;
      if (q <= 0) {
        out.subscribe = { ok: false, msg: '当前没有可用的微信订阅额度，请先点「开启微信提醒」授权一次' };
      } else {
        try {
          await sendSubscribe(OPENID, cfg, p);
          subs[OPENID] = { count: q - 1, ts: Date.now() };
          await saveConfig({ subs: subs });
          out.subscribe = { ok: true, msg: '已发送，剩余额度 ' + subs[OPENID].count };
        } catch (e) {
          const msg = (e && e.errMsg) || (e && e.message) || String(e);
          out.subscribe = { ok: false, msg: '发送失败：' + msg };
        }
      }
    }
    return out;
  }

  // 下单后推送（由 createOrder 云函数内部调用）
  if (action === 'pushOrder') {
    const p = await buildPayload(event.orderId || '', event.orderNo || '');
    const out = { success: true, wecom: null, subscribe: [] };
    const hook = getWecomWebhooks(cfg).order;

    if (hook) {
      try {
        out.wecom = await pushWecom(hook, buildOrderMarkdown(p));
      } catch (e) {
        out.wecom = { ok: false, msg: (e && e.message) || String(e) };
      }
    } else {
      out.wecom = { ok: false, msg: '未配置「订单消息」Webhook（通知设置里为「订单消息」粘贴地址，跳过）' };
    }

    if (cfg.tmplId) {
      const subs = Object.assign({}, cfg.subs || {});
      const admins = await listAdminOpenids();
      let changed = false;
      for (const openid of admins) {
        const q = (subs[openid] && subs[openid].count) || 0;
        if (q <= 0) continue;
        try {
          await sendSubscribe(openid, cfg, p);
          subs[openid] = { count: q - 1, ts: Date.now() };
          changed = true;
          out.subscribe.push({ openid: openid, ok: true, left: subs[openid].count });
        } catch (e) {
          const msg = (e && e.errMsg) || (e && e.message) || String(e);
          // 43101 = 用户拒绝接收 / 无订阅额度；模板字段不匹配时也直接清零，避免每次下单都白试
          if (/43101|47003|43104|无效|不存在|refuse/i.test(msg)) {
            subs[openid] = { count: 0, ts: Date.now() };
            changed = true;
          }
          out.subscribe.push({ openid: openid, ok: false, msg: msg });
        }
      }
      if (changed) await saveConfig({ subs: subs });
    }
    return out;
  }

  // 取消订单推送（需求⑤：由 deleteOrder 云函数在删除成功后调用，订单文档已删，
  // 故快照全部由 event 传入，不再读库）。同样走企微 + 微信订阅双通道，尽力而为。
  if (action === 'pushOrderCancel') {
    const items = Array.isArray(event.items) ? event.items : [];
    // 需求③：商品型号及数量完整展示（取消单同样不显示金额、不显示结尾引导行）
    // 🚨 2026-11-02：企微 markdown 改为「每型号一行」（goodsLines），订阅消息仍用单行摘要 goods
    const goodsLines = items.length
      ? items.map((i) => (i.model || '商品') + ' ×' + (i.quantity || 1))
      : [];
    const p = {
      orderNo: event.orderNo || '',
      customer: event.customer || '未填写',
      goodsLines: goodsLines,
      goods: goodsLines.length ? goodsLines.join('、') : '见订单详情',
      remark: String(event.remark || ''),
      timeText: fmtTime(new Date()),
      fallback: '订单已取消'
    };
    const out = { success: true, wecom: null, subscribe: [] };
    const hook = getWecomWebhooks(cfg).order;

    if (hook) {
      try {
        out.wecom = await pushWecom(hook, buildCancelMarkdown(p));
      } catch (e) {
        out.wecom = { ok: false, msg: (e && e.message) || String(e) };
      }
    } else {
      out.wecom = { ok: false, msg: '未配置「订单消息」Webhook（通知设置里为「订单消息」粘贴地址，跳过）' };
    }

    if (cfg.tmplId) {
      const subs = Object.assign({}, cfg.subs || {});
      const admins = await listAdminOpenids();
      let changed = false;
      for (const openid of admins) {
        const q = (subs[openid] && subs[openid].count) || 0;
        if (q <= 0) continue;
        try {
          await sendSubscribe(openid, cfg, p);
          subs[openid] = { count: q - 1, ts: Date.now() };
          changed = true;
          out.subscribe.push({ openid: openid, ok: true, left: subs[openid].count });
        } catch (e) {
          const msg = (e && e.errMsg) || (e && e.message) || String(e);
          if (/43101|47003|43104|无效|不存在|refuse/i.test(msg)) {
            subs[openid] = { count: 0, ts: Date.now() };
            changed = true;
          }
          out.subscribe.push({ openid: openid, ok: false, msg: msg });
        }
      }
      if (changed) await saveConfig({ subs: subs });
    }
    return out;
  }

  // 客户自助下单即时提醒：由 createOrder 在「客户自己下的单」落库后 fire-and-forget 触发。
  // 仅 createdByAdmin=false 触发（代客单是管理员自己在操作，不催）。走企微 + 微信订阅消息双通道，
  // 与 pushOrder 同源，尽力而为，任一通道失败不影响下单。
  if (action === 'pushCustomerOrder') {
    const p = await buildCustomerOrderPayload(event.orderId || '');
    const out = { success: true, wecom: null, subscribe: [] };
    const hook = getWecomWebhooks(cfg).customer;
    if (hook) {
      try {
        out.wecom = await pushWecom(hook, buildCustomerOrderMarkdown(p));
      } catch (e) {
        out.wecom = { ok: false, msg: (e && e.message) || String(e) };
      }
    } else {
      out.wecom = { ok: false, msg: '未配置「客户下单提醒」Webhook（通知设置里为「客户下单提醒」粘贴地址，跳过）' };
    }
    if (cfg.tmplId) {
      const subs = Object.assign({}, cfg.subs || {});
      const admins = await listAdminOpenids();
      let changed = false;
      for (const openid of admins) {
        const q = (subs[openid] && subs[openid].count) || 0;
        if (q <= 0) continue;
        try {
          await sendSubscribe(openid, cfg, p);
          subs[openid] = { count: q - 1, ts: Date.now() };
          changed = true;
          out.subscribe.push({ openid: openid, ok: true, left: subs[openid].count });
        } catch (e) {
          const msg = (e && e.errMsg) || (e && e.message) || String(e);
          if (/43101|47003|43104|无效|不存在|refuse/i.test(msg)) {
            subs[openid] = { count: 0, ts: Date.now() };
            changed = true;
          }
          out.subscribe.push({ openid: openid, ok: false, msg: msg });
        }
      }
      if (changed) await saveConfig({ subs: subs });
    }
    return out;
  }

  // 工程商认证待审核推送：由 applyPriceAuth 云函数在用户提交认证成功后内部调用（fire-and-forget）。
  // 不校验调用者身份（仅做内部通知），但必须校验 cert 数据完整，避免推空消息。
  if (action === 'pushCert') {
    const cert = event.cert || {};
    if (!cert.company && !cert.name) {
      return { success: false, errMsg: 'cert 数据缺失（company/name 至少一项）' };
    }
    const p = buildCertPayload(cert);
    const out = { success: true, wecom: null, subscribe: [] };
    const hook = getWecomWebhooks(cfg).cert;

    if (hook) {
      try {
        out.wecom = await pushWecom(hook, buildCertMarkdown(p));
      } catch (e) {
        out.wecom = { ok: false, msg: (e && e.message) || String(e) };
      }
    } else {
      out.wecom = { ok: false, msg: '未配置「工程商认证」Webhook（通知设置里为「工程商认证」粘贴地址，跳过）' };
    }

    if (cfg.tmplId) {
      const subs = Object.assign({}, cfg.subs || {});
      const admins = await listAdminOpenids();
      let changed = false;
      for (const openid of admins) {
        const q = (subs[openid] && subs[openid].count) || 0;
        if (q <= 0) continue;
        try {
          await sendSubscribe(openid, cfg, p, 'pages/admin/customers');
          subs[openid] = { count: q - 1, ts: Date.now() };
          changed = true;
          out.subscribe.push({ openid: openid, ok: true, left: subs[openid].count });
        } catch (e) {
          const msg = (e && e.errMsg) || (e && e.message) || String(e);
          if (/43101|47003|43104|无效|不存在|refuse/i.test(msg)) {
            subs[openid] = { count: 0, ts: Date.now() };
            changed = true;
          }
          out.subscribe.push({ openid: openid, ok: false, msg: msg });
        }
      }
      if (changed) await saveConfig({ subs: subs });
    }
    return out;
  }

  return { success: false, errMsg: '未知 action：' + action };
};
