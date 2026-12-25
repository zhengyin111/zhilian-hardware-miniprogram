const { themed } = require('../../utils/theme');
const tabHost = require('../../utils/tab-host');
// pages/admin/customers.js
const { copySimple } = require('../../utils/clipboard');
// 客户与授权管理（管理员）：授权已合并进客户档案（见卡片「权限」徽章 + 内联编辑）。
//  ⚠️ 客户档案与用户端 users 资料完全隔离：这里怎么改都不影响客户自己登录看到的资料，
//     但「权限」读的是关联登录用户的 role / 经销商价，编辑会直接改 users。
//  ⚠️ 显示模型：建档并关联注册用户后，卡片主信息显示「用户注册信息」（管理员不可改），
//     管理员填的归档字段降级为「备注」；未关联的客户仍由管理员全权编辑。
//
//  本版大改（v1.0.85）：建档客户 与 注册登录客户 分两个 Tab 分列显示，各自带「客户标签」筛选；
//  两类客户都能做品牌授权、ERP 对应、互相合并、由管理员代客开单。合并（建档↔注册关联）
//  走 linkUser，后端会把建档客户的公司名写入注册用户的 remarks（需求：手动新增客户公司名 → 注册用户备注）。
const { callFunction } = require('../../utils/cloud');
const { isAdmin, isSuper } = require('../../utils/auth');
// 搜索关键词匹配（纯函数）：认证申请里的公司/姓名/电话也参与匹配。
// 🚨 待认证的人 company 常为空、资料只写在 certApply 里，只用注册资料匹配会出现
//    「待认证 1，点进去空的，怎么都找不到他」（2026-11-26 实际事故）。
const { customerMatchKeyword } = require('./services/customerMatch');
const { adminSetPerm, reviewCert } = require('../../services/user');
const { getAllProducts } = require('../../services/product');
// 从「ERP 对接」页合并过来的客户映射能力：批量按公司名精确匹配管家婆客户档案
// 🚨 连 ERP 的动作一律走 driveJob（后台接力），不能同步直调 —— 见 services/erp.js 顶部注释
const { driveJob, erpApiEtypeList, erpApiEtypeRefresh } = require('../../services/erp');

// XLSX 解析库与「上传商品」共用同一份（pages/admin/vendor/）。
// 🚨 必须 try/catch：require 抛错会让本文件整个加载失败、Page() 不注册 → 页面纯白且不报错
//    （这个坑在商品管理页出过一次，排查成本极高）。兜住后页面照常渲染，只是导入不可用。
let XLSX = null;
try {
  XLSX = require('./vendor/xlsx.full.min.js');
} catch (e) {
  XLSX = null;
  console.error('[customers] xlsx 解析库加载失败', e);
}

// ── 批量上传：《客户上传模版》列头 → 字段 ──────────────────────────────
// 一个字段允许多个叫法（公司/单位名称、手机/电话…），解析时按列顺序取第一个命中的。
const CUST_HEADER_MAP = {
  '公司名称': 'company', '公司': 'company', '单位名称': 'company', '客户名称': 'company',
  '姓名': 'name', '联系人': 'name', '联系人姓名': 'name',
  '备注名': 'alias', '简称': 'alias', '客户简称': 'alias',
  '电话': 'phone', '手机': 'phone', '手机号': 'phone', '联系电话': 'phone',
  '地址': 'address', '收货地址': 'address', '客户地址': 'address',
  '备注': 'note', '客户备注': 'note',
  // 经手人（业绩归属）：2026-10-14 新增列。编号列选填 —— 只填姓名时解析会自动
  // 用「已同步档案的姓名→编号」字典补（同步经手人成功过的客户都有这份对照）。
  '经手人': 'handlerName', '经手人姓名': 'handlerName', '业务员': 'handlerName', '业务员姓名': 'handlerName',
  '经手人编号': 'handlerId', '职员编号': 'handlerId'
};
// 模版自带的示例行（示例公司A…），导入前要删掉
const CUST_SAMPLE = /^示例|^公司[A-Za-z]?$/;

function custTextToMatrix(text) {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n')
    .filter(function (l) { return l.trim() !== ''; })
    .map(function (l) { return l.split('\t'); });
}

function custHeaderIndex(row) {
  const idx = {};
  (row || []).forEach(function (h, i) {
    const key = CUST_HEADER_MAP[String(h).trim()];
    if (key && !(key in idx)) idx[key] = i;
  });
  return idx;
}

// 定位表头行：模版第 1 行是标题说明、第 2 行才是表头，所以按「命中列头数量」打分取最高行。
function custLocateTable(rowsList) {
  let best = null;
  (rowsList || []).forEach(function (rows) {
    if (!rows || !rows.length) return;
    const limit = Math.min(rows.length, 12);
    for (let i = 0; i < limit; i++) {
      const idx = custHeaderIndex(rows[i]);
      if (!('company' in idx)) continue;
      const score = Object.keys(idx).length;
      if (score < 2) continue; // 只认「公司」一列太容易误判说明文字
      if (!best || score > best.score) best = { rows: rows, headerRow: i, idx: idx, score: score };
    }
  });
  return best;
}

// erpEtypeid / erpEtypeName = 该 ERP 客户档案上指定的**经手人**（业绩归属）。
// 🚨 它跟 erpBtypeid 是同一笔绑定动作的两半，必须一起提交给 customers.save：
//    绑定/换绑/解绑时留着旧经手人 =「客户已换绑、开单却把业绩算给上一个业务员」，比没有更糟。
const EMPTY_FORM = { id: '', company: '', name: '', alias: '', phone: '', address: '', note: '', erpBtypeid: '', erpName: '', erpCode: '', erpEtypeid: '', erpEtypeName: '', linkOpenid: '' };

// v1.6.58：客户与授权只发价目档（工程商 / 经销商），访客=未授权的默认态。
// 平台管理员属于「身份」不是价目档，只允许超管在自己公司的成员管理里设置。
const ROLE_OPTIONS = [
  { value: 'visitor', label: '访客（未授权）' },
  { value: 'wholesaler', label: '工程商' },
  { value: 'dealer', label: '经销商' }
];
const ROLE_LABEL = { visitor: '访客', wholesaler: '工程商', dealer: '经销商', admin: '管理员' };

// ── 两类客户的口径（需求口径，务必按这个来，不要再自行发挥）────────────────
//   ① 注册客户 = 自己注册过小程序的登录用户（users 集合）。
//   ② 手动客户 = 管理员在后台手动新增的档案（customers 集合）。
//   手动客户一旦被「合并」到某个注册用户，就从手动列表里**消失**，只留在注册客户列表，
//   手动填的信息转成该注册用户的备注（备注由云端 applyArchiveRemarks 写入）。
//   所以：手动列表里永远只有「未合并」的档案；合并过的只看注册列表。
//
// 注册客户分栏：全部 / 待认证 / 已映射 / 未映射 / 已合并 / 已授权 / 未授权
//   ⚠️「已合并」必然已授权：合并时云端 ensureAuthorizedOnMerge 会兜底授权，
//      所以「已合并」是「已授权」的子集，两个分栏都要能筛出来。
//   「待认证」= 提交了工程商认证、状态为 pending、待管理员审核的客户（认证是按注册账号申请的，只在注册客户分栏）。
const REG_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待认证' },
  { key: 'mapped', label: '已映射' },
  { key: 'unmapped', label: '未映射' },
  { key: 'merged', label: '已合并' },
  { key: 'auth', label: '已授权' },
  { key: 'unauth', label: '未授权' },
  { key: 'hashandler', label: '有经手人' },
  { key: 'nohandler', label: '无经手人' }
];
// 手动客户分栏：全部 / 已映射 / 未映射 / 已授权 / 未授权
//   没有「已合并」——合并过的已经挪到注册客户那边去了，这里不该再出现。
const ARCH_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'mapped', label: '已映射' },
  { key: 'unmapped', label: '未映射' },
  { key: 'auth', label: '已授权' },
  { key: 'unauth', label: '未授权' },
  { key: 'hashandler', label: '有经手人' },
  { key: 'nohandler', label: '无经手人' }
];

// 「有经手人」的判定（卡片显示与「无经手人」分栏同口径，别各写一套）
// 🚨 '0' = ERP「没设经手人」被旧版同步误记的脏值：显示与判定都当「没有」，
//    重跑「同步经手人」会自动重读修复（云端 handlerSyncTargets 已把 '0' 视为待补）。
function isRealEtype(v) { const s = String(v == null ? '' : v).trim(); return !!s && s !== '0'; }
function hasHandler(r) { return !!(r && (isRealEtype(r.erpEtypeName) || isRealEtype(r.erpEtypeid))); }
// 卡片/表单展示用的经手人文本：'0' 显示为空，不再出现误导的「经手人 0」
function handlerShowText(etid, etname) {
  if (isRealEtype(etname)) return String(etname).trim();
  if (isRealEtype(etid)) return String(etid).trim();
  return '';
}

// 北京时间格式化（GMT+8，与云函数侧 fmtTime 同口径），用于认证提交时间等展示
function fmtBeiingTime(ts) {
  const d = (ts instanceof Date) ? ts : new Date(Number(ts) || 0);
  if (isNaN(d.getTime())) return '';
  const b = new Date(d.getTime() + 8 * 3600000);
  const p2 = function (n) { return String(n).padStart(2, '0'); };
  return b.getUTCFullYear() + '-' + p2(b.getUTCMonth() + 1) + '-' + p2(b.getUTCDate()) +
    ' ' + p2(b.getUTCHours()) + ':' + p2(b.getUTCMinutes());
}

function isAuthorized(u) {
  if (!u) return false;
  const pa = u.pricesAuthorized || {};
  return u.role === 'wholesaler' || u.role === 'dealer' || u.role === 'admin' ||
    !!pa.wholesale || (pa.dealerBrands || []).length > 0;
}

// v1.3.55：代客开单横幅上的「按哪档价在算」。
// 🚨 口径必须与 utils/auth.getPriceCtx 的判定**逐条对齐**：
//    这里说「经销商价」而实际给的是零售价（或反过来），管理员就完全没法判断这张单该报多少。
function priceNoteOf(info) {
  const role = String((info && info.priceRole) || 'visitor');
  const brands = (info && info.priceBrands) || [];
  const wholesale = !!(info && info.priceWholesale);
  const isDealer = role === 'dealer' || !!(info && info.priceDealer);
  const hasCost = wholesale || isDealer || role === 'wholesaler' || role === 'admin';
  // 🚨 必须与 auth.getPriceCtx 的 wholesale/dealer 判定完全一致。
  //    经销商**兼有成本价**：已放通品牌按经销商价，没放通的按成本价 —— 两种都要说出来，
  //    只说一种会让管理员以为所有货都按同一个价算。
  if (isDealer && brands.length && hasCost) {
    return '成本价；「' + brands.join('、') + '」按经销商价';
  }
  if (isDealer && !brands.length) return '成本价（经销商未放通品牌）';
  if (hasCost) return '成本价';
  // 客户没有任何授权 → 就是零售价。写清楚比写「按授权价」有用：
  // 管理员看到「零售价」才知道该客户还没开通，不会以为是系统算错了。
  return '零售价（该客户未开通价目授权）';
}

// 权限徽章文本 + 配色（按角色）
function permInfo(u) {
  const role = (u && u.role) || 'visitor';
  const label = ROLE_LABEL[role] || role;
  let text = label;
  if (role === 'dealer' && (u.dealerBrands || []).length) {
    text = label + '（' + u.dealerBrands.length + '品牌）';
  } else if (role !== 'dealer' && u && u.wholesale) {
    text = label + ' · 成本价';
  }
  return { text: text, cls: 'perm-' + role };
}

// 注册客户行：把云端 users 记录铺成卡片用的显示模型。
// ⚠️ meta 一行摘要（手机 + ERP）在 JS 里拼好 —— WXML 里不能调方法。
// ⚠️ noOpenid：users 文档缺 _openid（早期云端 add 出来的老数据），
//    这类记录原来是直接被过滤掉的，人在列表里凭空消失。现在照样列出来并标黄。
function regRowOf(u, extra) {
  const ri = { role: u.role || 'visitor', wholesale: !!u.wholesale, dealerBrands: u.dealerBrands || [] };
  const erpBound = !!u.erpBound;
  const row = {
    kind: 'reg',
    openid: u.openid || '',
    docId: u.docId || '',
    noOpenid: !!u.noOpenid,
    cloudOnly: false,
    company: u.company || '', name: u.name || '', nick: u.nick || '', phone: u.phone || '',
    // 「我的公司」档案名（v1.5.154）：创始人资料 company 常留空/写别名，分组时按它归到公司卡
    ownCompany: u.ownCompany || '',
    role: ri.role, wholesale: ri.wholesale, dealerBrands: ri.dealerBrands,
    // 公司内部身份（创始人 / 管理员 / 员工）：云端按 customers.ownerOpenid / admins 算出
    companyRole: u.companyRole || 'member',
    companyRoleText: ({ founder: '创始人', admin: '管理员', member: '员工' })[u.companyRole || 'member'] || '员工',
    showStock: !!u.showStock,   // 需求③：查看库存开关（授权弹层回显）
    merged: !!u.merged,
    archiveId: u.archiveId || '',
    erpBtypeid: u.erpBtypeid || '', erpName: u.erpName || '', erpCode: u.erpCode || '',
    // 业绩归属：云端把「档案上的经手人」与「erpCustomers 映射里的经手人」取了个有值优先
    erpEtypeid: u.erpEtypeid || '', erpEtypeName: u.erpEtypeName || '',
    erpBound: erpBound,
    erpShowName: u.erpName || u.erpCode || '',
    // 卡片上要能直接看出「这张单开了，业绩算谁」——不显示的话，
    // 管理员只能到开单时才从经手人输入框里发现，等于没有核对手段。
    erpHandlerShow: handlerShowText(u.erpEtypeid, u.erpEtypeName),
    remarks: u.remarks || '',
    // 员工个人备注（挂在 users.staffRemark，与公司档案备注无关）
    staffRemark: u.staffRemark || '',
    // 工程商认证（管理员「待认证」区审核）：pending 才需操作，approved/rejected 仅展示徽标。
    certApply: u.certApply || null,
    certPending: !!(u.certApply && u.certApply.status === 'pending'),
    certStatus: (u.certApply && u.certApply.status) || '',
    certCompany: (u.certApply && u.certApply.company) || '',
    certName: (u.certApply && u.certApply.name) || '',
    certPhone: (u.certApply && u.certApply.phone) || '',
    certRemark: (u.certApply && u.certApply.remark) || '',
    certAppliedAt: (u.certApply && u.certApply.appliedAt) || 0,
    certAppliedText: ((u.certApply && u.certApply.appliedAt) ? fmtBeiingTime(u.certApply.appliedAt) : ''),
    authorized: !!u.authorized || isAuthorized({ role: ri.role, pricesAuthorized: { wholesale: ri.wholesale, dealerBrands: ri.dealerBrands } }),
    perm: permInfo(ri),
    // ⚠️ 兜底要一路退到手机号：不少注册用户只登录过、没填公司也没同步微信昵称
    //    （userInfo 要用户单独授权），卡片上会显示成「（未填公司）」，管理员根本认不出是谁
    //    —— 这也是「人明明注册了，在客户管理里就是找不到」的表现之一。
    // ⚠️ 认证申请里的公司/姓名要排在「未填」前面：待认证的人注册资料常常是空的，
    //    他填的资料只在 certApply 里。不拿它兜底，卡片标题就是「（未填资料）」，
    //    管理员看到一张没有名字的卡片，等于看不见这个人。
    displayName: u.company || (u.certApply && u.certApply.company) ||
      u.nick || u.name || (u.certApply && (u.certApply.name || u.certApply.phone)) ||
      (u.phone ? u.phone : ''),
    meta: '手机 ' + (u.phone || '未填') + ' · ERP ' + (erpBound ? (u.erpName || u.erpCode || '已映射') : '未映射 · 不可开单'),
    _open: false
  };
  return Object.assign(row, extra || {});
}

// 被排除在客户列表外的账号（role=admin）：**照样要显示出来**。
// 管理员看到「共 8 个只列出 6 个」时，必须能一眼确认少的那两个是谁 ——
// 否则只能靠猜（是不是数据丢了？是不是曹骞被误设成管理员了？）。
function adminRowOf(x) {
  return {
    kind: 'reg', isAdminRow: true,
    openid: x.openid || '', docId: 'admin_' + (x.openid || x.name || 'x'),
    noOpenid: !x.openid, cloudOnly: false,
    company: x.name || '', name: '', nick: '', phone: x.phone || '',
    role: 'admin', wholesale: true, dealerBrands: [],
    merged: false, archiveId: '',
    erpBtypeid: '', erpName: '', erpCode: '', erpBound: false, erpShowName: '',
    erpEtypeid: '', erpEtypeName: '', erpHandlerShow: '',
    remarks: '', authorized: true,
    isSuper: !!x.isSuper,
    perm: { text: x.isSuper ? '超级管理员' : '平台管理员', cls: 'perm-admin' },
    displayName: x.name || '（未填资料）',
    meta: '手机 ' + (x.phone || '未填') + (x.isSuper ? ' · 超出公司、不归公司管' : ' · 平台管理后台身份，仍归公司管理'),
    _open: false
  };
}

const { shareCard, timelineCard } = require('../../utils/share');

// v1.5.111 公司卡片聚合：注册客户按公司名分组 —— 列表只显示「公司 + 映射的 ERP 客户名」，
// 员工折叠进公司卡片；认证状态/身份/映射跟随公司展示（员工行不再各自挂徽标）。
const ROLE_RANK = { dealer: 3, wholesaler: 2, visitor: 1 };
function bestPermOf(members) {
  let best = null, bestRank = -1;
  (members || []).forEach((m) => {
    const rank = ROLE_RANK[m.role] || 0;
    if (rank > bestRank) { bestRank = rank; best = m; }
  });
  return (best && best.perm) || { text: '访客', cls: 'perm-visitor' };
}
const COMPANY_ROLE_RANK = { founder: 3, admin: 2, member: 1 };
// ERP 身份键：仅用于**分组聚合**——把挂到同一个 ERP 客户的多个账号归到同一张公司卡，
// 但卡内每位账号仍是独立成员（v1.5.117 撤销了按此键折叠成员的逻辑，避免多员工公司只剩一人）。
function erpIdentityOf(r) {
  if (!r) return '';
  if (r.erpBtypeid) return 'b:' + r.erpBtypeid;
  if (r.erpName) return 'n:' + r.erpName;
  if (r.erpCode) return 'c:' + r.erpCode;
  return '';
}
function buildCompanyGroups(list) {
  // v1.5.154 修复「好多公司看不到创始人」：
  // 旧实现给每位成员只算一个键（有 ERP 用 ERP 身份，否则公司名，否则 openid），
  // 创始人自己的「我的公司」档案往往没绑 ERP / 资料里的 company 留空或写别名，
  // 于是创始人被拆到另一张卡（单独一张「xxx 创始人」），真正带员工的 ERP 公司卡里全是「员工」。
  // 现在用并查集把「同 ERP 身份」「同公司名（含我的公司档案名）」的成员并回同一家公司卡。
  const order = [];
  const seen = {};
  const rows = [];
  (list || []).forEach(function (r, idx) {
    if (r.isAdminRow) return; // 管理员账号不属于任何公司，不进分组
    // 同一个人可能在 users / 档案 / 搜索补查里重复出现，按 openid 或文档 id 去重
    const uid = r.openid || r.docId || ('row_' + idx);
    if (seen[uid]) return;
    seen[uid] = 1;
    rows.push(r);
  });
  const compOf = function (r) { return String(r.ownCompany || r.company || '').trim(); };
  const parent = rows.map(function (_, i) { return i; });
  function find(i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; }
  function union(a, b) { a = find(a); b = find(b); if (a !== b) parent[b] = a; }
  // ① 同 ERP 身份（btypeid / erpName / erpCode）必并
  const eidFirst = {};
  rows.forEach(function (r, i) {
    const eid = erpIdentityOf(r);
    if (!eid) return;
    if (eidFirst[eid] === undefined) eidFirst[eid] = i;
    else union(i, eidFirst[eid]);
  });
  // ② 同公司名：只要有一方没绑 ERP（创始人常见）或同 ERP，就并到同一张公司卡；
  //    两个都绑了不同 ERP 的同名客户不强行合并（避免张冠李戴）
  const nameFirst = {};
  rows.forEach(function (r, i) {
    const name = compOf(r);
    if (!name) return;
    if (nameFirst[name] === undefined) { nameFirst[name] = i; return; }
    const j = nameFirst[name];
    if (!erpIdentityOf(r) || !erpIdentityOf(rows[j]) || erpIdentityOf(r) === erpIdentityOf(rows[j])) union(i, j);
  });
  const map = {};
  rows.forEach(function (r, i) {
    const root = find(i);
    let g = map[root];
    if (!g) {
      g = map[root] = { key: '', company: '', erpBound: false, erpShowName: '', archiveId: '', members: [] };
      order.push(g);
    }
    g.members.push(r);
  });
  order.forEach(function (g) {
    // 公司卡名：优先「我的公司」档案名（官方全称），其次成员资料公司名 / ERP 名 / 显示名
    const ownName = (g.members.map(function (m) { return m.ownCompany; }).filter(Boolean))[0] || '';
    const memberName = (g.members.map(function (m) { return m.company; }).filter(Boolean))[0] || '';
    const erpName = (g.members.map(function (m) { return m.erpName; }).filter(Boolean))[0] || '';
    g.company = ownName || memberName || erpName || g.members[0].displayName || '（未填公司）';
    const names = g.members.map(function (m) { return String(m.ownCompany || m.company || '').trim(); }).filter(Boolean);
    g.key = (g.members.map(erpIdentityOf).filter(Boolean)[0] ? 'e:' + g.members.map(erpIdentityOf).filter(Boolean)[0] : (names[0] ? 'c:' + names[0] : 'u:' + (g.members[0].openid || g.members[0].docId)));
    g.erpBound = g.members.some(function (m) { return m.erpBound; });
    const em = g.members.filter(function (m) { return m.erpBound && (m.erpShowName || m.erpName); })[0] || g.members.filter(function (m) { return m.erpShowName || m.erpName; })[0];
    g.erpShowName = em ? (em.erpShowName || em.erpName || '') : '';
    const am = g.members.filter(function (m) { return m.archiveId; })[0];
    g.archiveId = am ? am.archiveId : '';
    g._open = false;
    // 创始人 / 管理员排到上面，同一档按名字排，展开后一眼看清公司骨架
    g.members.sort(function (a, b) {
      const d = (COMPANY_ROLE_RANK[b.companyRole] || 1) - (COMPANY_ROLE_RANK[a.companyRole] || 1);
      if (d) return d;
      return String(a.displayName || a.nick || a.name || '').localeCompare(String(b.displayName || b.nick || b.name || ''));
    });
    // v1.5.157 单创始人防御：一张公司卡最多一个「创始人」。
    // 云端已只把自建档案 owner 标创始人；但历史脏数据里同一公司名可能落两位 founder
    //（例：同一家公司被两个账号各自创建过自建档案），此处兜底只留一位，其余降为管理员，
    // 避免展开卡片看到两个「创始人」。优先保留带 ownCompany（正式公司档案）的那位。
    const founders = g.members.filter(function (m) { return m.companyRole === 'founder'; });
    if (founders.length > 1) {
      founders.sort(function (a, b) {
        return (b.ownCompany ? 1 : 0) - (a.ownCompany ? 1 : 0);
      });
      for (let fi = 1; fi < founders.length; fi++) {
        founders[fi].companyRole = 'admin';
        founders[fi].companyRoleText = '管理员';
      }
      // 降级后重新排序，保证保留的创始人仍在最前
      g.members.sort(function (a, b) {
        const d = (COMPANY_ROLE_RANK[b.companyRole] || 1) - (COMPANY_ROLE_RANK[a.companyRole] || 1);
        if (d) return d;
        return String(a.displayName || a.nick || a.name || '').localeCompare(String(b.displayName || b.nick || b.name || ''));
      });
    }
    g.memberCount = g.members.length;
    g.perm = bestPermOf(g.members);                                   // 身份跟随公司（取最强档展示）
    g.anyPending = g.members.some(function (m) { return m.certPending; });              // 认证状态跟随公司
    // 加入一家已认证公司后，个人历史上的「驳回」不再代表当前状态：
    // 公司里有认证通过的人，或公司已绑 ERP 且本人有经销商/工程商身份，就摘掉驳回标签。
    g.anyApproved = g.members.some(function (m) { return m.certStatus === 'approved'
      || (g.erpBound && (m.role === 'dealer' || m.role === 'wholesaler')); });
    g.anyRejected = !g.anyPending && !g.anyApproved && g.members.some(function (m) { return m.certStatus === 'rejected'; });
    g.anyMerged = g.members.some(function (m) { return m.merged; });
  });
  return order;
}

Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    isAdmin: false,

    /* ===== Tab ===== */
    // v1.6.59：默认「全部」——一张列表同看注册客户 + 手动新增客户；
    // 'reg' = 注册客户（自己注册的）；'archive' = 手动新增客户（管理员建档）
    tab: 'all',

    /* ===== ERP 客户映射（一键匹配） ===== */
    custImporting: false,
    custImportLog: '',

    /* ===== 列表 ===== */
    loading: true,
    keyword: '',
    archiveRows: [],   // 建档客户（全部）
    regRows: [],       // 注册登录客户（全部，含已关联 / 未建档）
    myOpenid: '',      // v1.6.12：本人 openid（管理员分栏里不能改自己的超管身份）
    archiveFiltered: [],
    regFiltered: [],
    companyGroups: [], // v1.5.111 公司卡片聚合（reg 视图）
    // 被搜索词挡掉的条数（本分栏内）：空列表时用来区分「真没有」和「被搜索挡住」
    archKwHidden: 0,
    regKwHidden: 0,
    counts: { archive: {}, reg: {}, all: 0 },
    pendingCertCount: 0, // 「待认证」红点：仍有 pending 状态的认证申请数
    diag: null, // 云端诊断：库里多少 / 列出多少 / 未列入的是谁
    diagText: '', diagWarn: false, excluded: [],

    /* ===== 建档客户筛选 ===== */
    archFilters: ARCH_FILTERS,
    archSegment: 'all',
    /* ===== 注册客户筛选 ===== */
    regFilters: REG_FILTERS,
    regSegment: 'all',

    /* ===== 编辑弹层（建档客户新增 / 编辑 / 注册用户建档并合并） ===== */
    showForm: false,
    editingLinked: false, // 正在编辑的是否「已关联注册用户」：公司/姓名/手机只读（注册信息不可改）
    form: EMPTY_FORM,
    saving: false,

    /* ===== 关联注册用户弹层（建档客户 → 选注册用户合并） ===== */
    showUsers: false,
    users: [],
    shownUsers: [],
    userKeyword: '',
    linkingId: '',
    loadingUsers: false,

    /* ===== 选建档客户弹层（注册用户 → 合并到已有建档客户） ===== */
    showArchives: false,
    archPickList: [],
    archPickShown: [],
    archPickKeyword: '',
    archPickOpenid: '',
    loadingArchives: false,

    /* ===== 员工个人备注弹层（v1.5.119）：只属于这位员工本人，与公司档案无关 ===== */
    staffNoteOpen: false,
    staffNoteOpenid: '',
    staffNoteName: '',
    staffNoteText: '',
    staffNoteSaving: false,

    /* ===== 经手人（业绩归属）设置弹层（注册客户卡片入口） ===== */
    // 合并过的档案在手动列表里不可见，注册卡片是改他们经手人的唯一入口。

    /* ===== 经手人选人弹层（从 ERP 职员表选，杜绝手填错编号） ===== */
    showEtypePicker: false,
    etypeWarn: false,         // 编辑表单：已存编号不在职员表里 → 显示「编号无效，请重选」
    etypeTarget: '',          // 'edit'=编辑表单 | 'handler'=注册卡片弹层
    etypeOptions: [],         // 过滤后的职员 {etypeid, etypeName, stop}
    etypeKeyword: '',
    etypeLoading: false,
    etypeErr: '',
    etypeNote: '',

    /* ===== 经手人总览（已映射 / 未映射两组名单） ===== */
    showEtypeOverview: false,
    etypeOverview: { used: [], unused: [], loading: false },

    /* ===== 批量上传客户（Excel） ===== */
    impOpen: false,      // 上传面板
    impPaste: false,     // 粘贴录入子面板（开发者工具里唯一能跑通的导入方式）
    impText: '',
    impRows: [],         // 预览行
    impDup: 0,           // 与现有档案重复的行数
    impBad: 0,           // 公司名称缺失的行数
    impMode: 'add',      // add=追加（跳过重复） / overwrite=覆盖（更新重复）
    impBusy: false,
    impResult: '',       // 导入结果（常驻可复制，别只用 toast）
    impFileName: '',

    /* ===== 认证通过面板（一次操作：定身份 + 合并） ===== */
    // 旧流程要点三次（通过 → 授权 → 合并）且每一跳都要重新找到这个人。
    // 现在点「通过」直接开面板：身份（含经销品牌）、库存、合并目标一次选完再提交。
    certSheet: false,
    certOpenid: '',
    certRow: null,            // 待审核的注册客户行（面板顶部展示申请资料）
    certRole: 'wholesaler',
    certRoleIndex: 1,
    certShowStock: true,
    certBrands: [],
    certBrandOptions: [],
    certBrandsText: '',
    certMergeMode: 'none',    // none = 只开权限 | archive = 合并到已有客户档案
    certMergeId: '',
    certMergeKeyword: '',
    certArchList: [],
    certArchHint: '',         // 「有 N 条同名档案，建议合并」这类提示
    certSaving: false,
    certRoleLabels: ['访客（零售价）', '工程商（成本价）', '经销商（成本价 + 按品牌经销价）'],
    certRoles: ['visitor', 'wholesaler', 'dealer'],

    /* ===== 授权内联编辑（复用原授权管理面板） ===== */
    // 首帧为空：品牌列表等 loadBrands 从云端 + 商品带回来（代码里没有品牌常量）
    brands: [],
    brandOptions: [],
    editing: null,
    editRole: 'visitor',
    roleIndex: 0,
    editWholesale: false,
    editBrands: [],
    editBrandsText: '',
    editHint: '',
    roleLabels: ROLE_OPTIONS.map((o) => o.label),
    roles: ROLE_OPTIONS.map((o) => o.value)
  },

  onShow() {
    const app = getApp();
    this.setData({ isAdmin: isAdmin(), myOpenid: (app && app.globalData && app.globalData.openid) || '' });
    this.refresh();
    // v1.8.57：取消进页面自动同步 —— ERP 客户抓取改为「只能手动点按钮触发」（
    //   用户要求：不要后台自动跑，免得每次都拉全量 ERP 档案；同步按钮 + 确认弹窗照旧）
  },

  /* ================= 数据加载 ================= */
  // 两类客户各自成表：
  //   · 注册客户 = users 全集（云端已排好，含「已合并」标记）
  //   · 手动客户 = customers 里**未合并**的档案（合并过的已被云端挪走，这里不再出现）
  // ⚠️ 以前注册客户是「孤儿用户 + 档案上挂的 linkedUser」拼出来的，只要其中一条链断
  //    （用户不在返回集合里 / 档案指向的用户查不到），该用户就两边都不显示 ——
  //    这就是「部分注册用户在管理员页面找不到」的原因。现在一律以 users 全集为准。
  /* ================= 批量上传客户（Excel） ================= */
  // 入口放在「手动新增客户」Tab 的顶栏（新增客户旁边）。流程与「上传商品」一致：
  //   下载模板 → 填 → 选文件（真机）/ 粘贴录入（开发者工具）→ 预览 → 追加或覆盖 → 导入。
  // 🚨 导入只写档案基本信息，**不写 ERP 客户**：ERP 绑定必须走「一键匹配 ERP 客户」或逐条绑定，
  //    否则表格里的名字会被当成已绑定 ERP，绕过代客开单的红线。
  openImport() {
    if (!XLSX) {
      wx.showModal({
        title: '解析库未加载',
        content: '表格解析库缺失，暂时无法批量上传。请联系开发同学确认代码里包含 pages/admin/vendor/xlsx.full.min.js。',
        showCancel: false
      });
      return;
    }
    this.setData({ impOpen: true, impResult: '' });
  },

  closeImport() {
    this.setData({ impOpen: false, impPaste: false, impText: '' });
  },

  // ---------- 下载模板 ----------
  // 模板在前端用 SheetJS 现生成，列头与解析用的 CUST_HEADER_MAP 完全同源，
  // 不会出现「模板列头和解析器对不上」的坑。PC 微信直接存盘，其它环境用文档预览打开（可转发保存）。
  downloadCustTemplate() {
    if (!XLSX) { wx.showToast({ title: '解析库未加载', icon: 'none' }); return; }
    wx.showLoading({ title: '生成模板…' });
    try {
      const wb = this.buildCustWorkbook();
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fs = wx.getFileSystemManager();
      const filePath = wx.env.USER_DATA_PATH + '/客户上传模板.xlsx';
      fs.writeFile({
        filePath: filePath, data: buf,
        success: () => this.saveCustTemplate(filePath),
        fail: () => { wx.hideLoading(); wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
      });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
    }
  },

  saveCustTemplate(filePath) {
    wx.hideLoading();
    const openDoc = () => {
      wx.openDocument({
        filePath: filePath, fileType: 'xlsx', showMenu: true,
        fail: () => wx.showToast({ title: '打开失败，请换真机 / PC 微信重试', icon: 'none' })
      });
    };
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({
        filePath: filePath,
        success: () => wx.showToast({ title: '模板已保存到本地', icon: 'success' }),
        fail: () => openDoc()
      });
    } else {
      openDoc();
    }
  },

  buildCustWorkbook() {
    const headers = ['公司名称', '姓名', '备注名', '电话', '地址', '经手人', '备注'];
    const aoa = [
      ['客户上传模板（按第 2 行表头填写；上传前请删除下方示例行）'],
      headers,
      ['示例科技有限公司', '张三', '示例科技', '13800000000', '示例市示例区示例路 1 号', '王经理', '上传前请删除此行']
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 16 }, { wch: 16 }, { wch: 30 }, { wch: 14 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '客户上传模板');
    const tips = [
      ['填写说明'],
      ['1. 公司名称必填（订单与 ERP 开单都要显示），姓名选填；公司名称为空的整行会被跳过'],
      ['2. 备注名选填：填了以后订单列表优先显示它'],
      ['3. 地址选填：填了以后代客开单默认带出这个地址'],
      ['4. 经手人选填（业绩归属人）：填姓名即可，系统会自动配上已同步过的编号；开单自动带出，业绩归他'],
      ['5. 导入只建客户档案，不绑 ERP 客户；ERP 绑定请用「一键匹配 ERP 客户」或逐条绑定'],
      ['6. 重复判定按「公司名称 + 姓名」：追加模式跳过，覆盖模式更新整条'],
      ['7. 不限条数：大表格一次选入即可，系统自动分批导入，无需拆表']
    ];
    const ws2 = XLSX.utils.aoa_to_sheet(tips);
    ws2['!cols'] = [{ wch: 70 }];
    XLSX.utils.book_append_sheet(wb, ws2, '填写说明');
    return wb;
  },

  // ---------- 选文件 / 粘贴 ----------
  pickCustFile() {
    const that = this;
    wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['xlsx', 'xls'],
      success: function (res) {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) return;
        that.parseCustFile(f.path, f.name);
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('cancel') < 0) wx.showToast({ title: '未选择文件', icon: 'none' });
      }
    });
  },

  parseCustFile(path, name) {
    const that = this;
    wx.showLoading({ title: '解析中…' });
    const fs = wx.getFileSystemManager();
    fs.readFile({
      filePath: path,
      success: function (r) {
        let located = null;
        try {
          const wb = XLSX.read(r.data, { type: 'array' });
          const tables = wb.SheetNames.map(function (n) {
            try { return XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '' }); } catch (e) { return []; }
          });
          located = custLocateTable(tables);
        } catch (e) {
          wx.hideLoading();
          wx.showToast({ title: '解析失败，请检查文件', icon: 'none' });
          return;
        }
        wx.hideLoading();
        if (!located) { wx.showToast({ title: '未找到客户表，请使用《客户上传模板》', icon: 'none' }); return; }
        that.buildCustPreview(located, name);
      },
      fail: function () { wx.hideLoading(); wx.showToast({ title: '读取文件失败', icon: 'none' }); }
    });
  },

  openCustPaste() { this.setData({ impPaste: true }); },
  closeCustPaste() { this.setData({ impPaste: false, impText: '' }); },
  onImpText(e) { this.setData({ impText: e.detail.value }); },

  confirmCustPaste() {
    const text = (this.data.impText || '').trim();
    if (!text) { wx.showToast({ title: '请先粘贴表格数据', icon: 'none' }); return; }
    const located = custLocateTable([custTextToMatrix(text)]);
    if (!located) { wx.showToast({ title: '未找到表头，请连同表头一起复制', icon: 'none' }); return; }
    this.buildCustPreview(located, '粘贴的数据');
  },

  // ---------- 预览 ----------
  // async：经手人「姓名→编号」字典优先用 ERP 职员表（全量、含还没客户在用的职员），
  // 拉取失败静默回落到「已同步客户列表」字典 —— 导入不被 ERP 故障卡死。
  async buildCustPreview(located, fileName) {
    const matrix = located.rows || [];
    const idx = located.idx || {};
    const start = (located.headerRow || 0) + 1;
    if (matrix.length <= start) { wx.showToast({ title: '表格里没有数据行', icon: 'none' }); return; }

    // 与现有档案查重（「公司名称 + 姓名」，和云端 batchSave 同一口径）
    const exist = {};
    (this.data.archiveRows || []).forEach(function (c) {
      exist[String(c.company || '').trim() + '|' + String(c.name || '').trim()] = true;
    });

    // 经手人「姓名 → 编号」字典：优先 ERP 职员表（权威、全量），
    // 当前列表已同步过的档案/注册客户做兜底（职员表拉不到时导入不被卡死）。
    // 🚨 编号是开单报文里对 ERP 职员的唯一凭据，配错 = 业绩算到别人头上 ——
    //    所以云端 batchSave 还会对照职员表快照逐行校验，这里配不上就留空并标错。
    let handlerDict = {};
    try {
      const etypes = await this.loadEtypes(false);
      (etypes || []).forEach(function (e) {
        const nm = String((e && e.etypeName) || '').trim().toLowerCase();
        if (nm && !handlerDict[nm]) handlerDict[nm] = String(e.etypeid || '').trim();
      });
    } catch (e) { /* 职员表拉不到：回落客户列表字典 */ }
    if (!Object.keys(handlerDict).length) {
      (this.data.archiveRows || []).concat(this.data.regRows || []).forEach(function (c) {
        const id = String((c && c.erpEtypeid) || '').trim();
        const nm = String((c && c.erpEtypeName) || '').trim().toLowerCase();
        if (id && nm && !handlerDict[nm]) handlerDict[nm] = id;
      });
    }

    const rows = [];
    const inFile = {};
    let dup = 0, bad = 0, sample = 0;
    for (let r = start; r < matrix.length; r++) {
      const line = matrix[r] || [];
      const pick = function (k) { return String(line[idx[k]] == null ? '' : line[idx[k]]).trim(); };
      const company = pick('company');
      const name = pick('name');
      if (!company && !name) continue; // 空行
      const row = {
        _k: 'r' + rows.length,
        company: company,
        name: name,
        alias: pick('alias'),
        phone: pick('phone'),
        address: pick('address'),
        note: pick('note'),
        _bad: false, _dup: false, _sample: false
      };
      // 经手人列：**表格里真的有这列才写键**（老模板没有 ⇒ 不传 ⇒ 云端不动库里的值）。
      // 只填姓名没填编号时，用已同步档案的「姓名→编号」字典自动补。
      if (idx.handlerName !== undefined || idx.handlerId !== undefined) {
        row.handlerName = pick('handlerName');
        row.handlerId = pick('handlerId');
        if (row.handlerName && !row.handlerId) {
          row.handlerId = handlerDict[row.handlerName.toLowerCase()] || '';
          row.handlerAuto = !!row.handlerId;   // 编号是自动配的，预览里说一声
          if (!row.handlerId) row._handlerBad = true;  // 职员表里没这个人 → 云端会拒，提前标出来
        }
      }
      if (CUST_SAMPLE.test(company)) { row._sample = true; sample++; }
      if (!company) { row._bad = true; bad++; }
      else {
        const k = company + '|' + name;
        if (exist[k] || inFile[k]) { row._dup = true; dup++; }
        inFile[k] = 1;
      }
      rows.push(row);
    }
    if (!rows.length) { wx.showToast({ title: '未解析到有效客户：「公司名称」列不能为空', icon: 'none' }); return; }
    this.setData({
      impRows: rows, impDup: dup, impBad: bad, impFileName: fileName || '',
      impPaste: false, impText: '', impResult: ''
    });
    if (sample) wx.showToast({ title: '含模板示例行，记得删掉', icon: 'none' });
  },

  onImpMode(e) { this.setData({ impMode: e.currentTarget.dataset.m }); },

  copyImpResult() {
    const t = this.data.impResult || '';
    if (!t) return;
    copySimple(t, '结果已复制');
  },

  // ⚠️ 不再限制 300 条：大表格（上千条）前端自动按 CHUNK 分批顺序提交，
  //    每批 ≤ 云端 batchSave 上限，单批都在 30s 预算内；管理员无需手动拆表。
  //    多批顺序执行：前一批写入后，后一批查重能正确命中（云端每批重新从库拉全量 existing）。
  async startCustImport() {
    const that = this;
    const rows = this.data.impRows || [];
    if (!rows.length) return;
    // 缺「公司 / 姓名」的行云端也会跳过：先说清楚，别让管理员以为全都导进去了
    if (this.data.impBad > 0) {
      const go = await new Promise(function (resolve) {
        wx.showModal({
          title: '有 ' + that.data.impBad + ' 行不完整',
          content: '公司名称为空的行无法建档，会被跳过。是否只导入其余 ' + (rows.length - that.data.impBad) + ' 条？',
          confirmText: '导入', cancelText: '取消',
          success: function (r) { resolve(!!r.confirm); }
        });
      });
      if (!go) return;
    }

    this.setData({ impBusy: true });
    const CHUNK = 200;           // 每批条数（< 云端 500 上限，留足余量）
    const mode = this.data.impMode;
    const total = rows.length;
    let added = 0, updated = 0, skipped = 0;
    const fails = [];
    try {
      for (let i = 0; i < total; i += CHUNK) {
        const sliceRows = rows.slice(i, i + CHUNK);
        const items = sliceRows.map(function (r) {
          const it = { company: r.company, name: r.name, alias: r.alias, phone: r.phone, address: r.address, note: r.note };
          // 经手人列：行里带键才传（云端「显式传才写」——老模板导入绝不抹掉已同步的经手人）
          if (r.handlerName !== undefined || r.handlerId !== undefined) {
            it.erpEtypeName = r.handlerName || '';
            it.erpEtypeid = r.handlerId || '';
          }
          return it;
        });
        wx.showLoading({ title: '导入 ' + Math.min(i + CHUNK, total) + ' / ' + total });
        const res = await callFunction('customers', { action: 'batchSave', mode: mode, items: items });
        if (!res || res.success === false) throw new Error((res && res.errMsg) || '导入失败');
        added += (res.added || 0);
        updated += (res.updated || 0);
        skipped += (res.skipped || 0);
        (res.fails || []).forEach(function (f) { fails.push(f); });
      }
      const lines = ['新增 ' + added + ' 个 · 更新 ' + updated + ' 个 · 跳过重复 ' + skipped + ' 个（共 ' + total + ' 条）'];
      if (fails.length) {
        lines.push('未导入 ' + fails.length + ' 条：' + fails.slice(0, 8).join('；') + (fails.length > 8 ? ' …' : ''));
      }
      lines.push('ERP 客户需另行匹配：导入只建档案，不会绑 ERP');
      this.setData({ impResult: lines.join('\n'), impRows: [], impBusy: false });
      wx.showToast({ title: '导入完成', icon: 'success' });
      this.refresh(); // 列表要立刻反映新增的客户
    } catch (e) {
      this.setData({ impBusy: false, impResult: '导入中断（已导入部分）：' + String((e && e.message) || e) + '\n' + (fails.length ? '未导入 ' + fails.length + ' 条' : '') });
      wx.showModal({ title: '导入中断', content: '已导入部分客户，稍后可重新导入剩余（重复行会自动跳过）。\n' + String((e && e.message) || e), showCancel: false });
    } finally {
      wx.hideLoading();
    }
  },

  refresh(kw) {
    const that = this;
    this.setData({ loading: true });
    callFunction('customers', { action: 'list', kw: kw || '' }).then(function (res) {
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');

      // ── 手动新增客户 ──
      // ⚠️ 口径：未关联的档案 +「它关联的那个注册账号已经不在了」的档案。
      //    删除注册用户时保留 linkedOpenid（openid 不变、重新注册能自动接回），
      //    若这里仍按「有 linkedOpenid 就隐藏」，那份档案会两边都看不见。
      const archives = (res.list || []).filter(function (c) {
        // 员工自己的公司档案（我的公司）不是「手动新增客户」，不进手动列表、也不参与合并 / 取消合并
        if (c.isOwnCompany) return false;
        return !c.linkedOpenid || !c.linkedAlive;
      }).map(function (c) {
        const pr = c.perm || null;
        const role = (pr && pr.role) || 'visitor';
        return {
          kind: 'archive',
          _id: c._id,
          // linkedMissing：账号已被删除，档案替他保留着关联（重新注册后自动接回）
          linkedOpenid: c.linkedOpenid || '', linkedMissing: !!c.linkedMissing,
          source: c.source || '',
          company: c.company || '', name: c.name || '', alias: c.alias || '',
          phone: c.phone || '', address: c.address || '', note: c.note || '',
          erpBtypeid: c.erpBtypeid || '', erpName: c.erpName || '', erpCode: c.erpCode || '',
          erpEtypeid: c.erpEtypeid || '', erpEtypeName: c.erpEtypeName || '',
          erpHandlerShow: handlerShowText(c.erpEtypeid, c.erpEtypeName),
          erpShowName: c.erpShowName || '', erpBound: !!c.erpBound,
          // 档案自带的价目预设（客户还没注册时也能先给价，合并后落到用户身上）
          permRole: role,
          permWholesale: !!(pr && pr.wholesale),
          permBrands: (pr && pr.dealerBrands) || [],
          permShowStock: !!(pr && pr.showStock),   // 需求③：档案预设的库存查看开关
          authorized: !!c.authorized,
          perm: permInfo({ role: role, wholesale: !!(pr && pr.wholesale), dealerBrands: (pr && pr.dealerBrands) || [] }),
          mapped: !!c.erpBound,
          _open: false
        };
      });

      // ── 注册客户（云端返回的 users 全集）──
      const users = res.users || res.orphanUsers || [];
      const regRows = users.map(function (u) { return regRowOf(u); });

      // 被排除的账号（绝大多数是 role=admin）：仅用于诊断文案，不再并入注册客户列表。
      // v1.6.60：管理员已全部移除，取消「管理员」分栏（不再追加 admin 筛选项 / 分栏卡片）。
      const diag = res.diag || null;
      const excluded = (diag && diag.excluded) || [];
      const adminRows = excluded.filter(function (x) { return x.reason === 'admin' && x.openid; })
        .map(function (x) { return adminRowOf(x); });
      const allRegRows = regRows;

      // 「待认证」红点：仍有 pending 状态的认证申请数（管理员进页面一眼可见要审核几单）
      const pendingCertCount = allRegRows.filter(function (r) { return r.certPending; }).length;

      const archCounts = {};
      ARCH_FILTERS.forEach(function (f) { archCounts[f.key] = that.countArch(archives, f.key); });
      const regFilters = REG_FILTERS;
      const regCounts = {};
      regFilters.forEach(function (f) { regCounts[f.key] = that.countReg(allRegRows, f.key); });

      that.setData({
        archiveRows: archives, regRows: allRegRows, excluded: excluded,
        regFilters: regFilters,
        counts: { archive: archCounts, reg: regCounts, all: (archCounts.all || 0) + (regCounts.all || 0) }, loading: false,
        pendingCertCount: pendingCertCount,
        // 诊断：库里多少 / 拉到多少 / 列出多少 / 未列入的是谁
        diag: diag,
        diagText: that.buildDiagText(diag, adminRows.length),
        diagWarn: that.buildDiagText(diag, adminRows.length, true)
      });
      that.applyFilter();
    }).catch(function (e) {
      that.setData({ loading: false });
      wx.showModal({ title: '读取失败', content: String((e && e.message) || e), showCancel: false });
    });
  },

  countArch(rows, key) {
    if (key === 'all') return rows.length;
    if (key === 'mapped') return rows.filter(r => r.erpBound).length;
    if (key === 'unmapped') return rows.filter(r => !r.erpBound).length;
    if (key === 'auth') return rows.filter(r => r.authorized).length;
    if (key === 'unauth') return rows.filter(r => !r.authorized).length;
    if (key === 'hashandler') return rows.filter(r => hasHandler(r)).length;
    if (key === 'nohandler') return rows.filter(r => !hasHandler(r)).length;
    return 0;
  },
  countReg(rows, key) {
    // 管理员不是客户：其余分栏一律不含管理员行，否则 Tab 上的客户数会被算多
    const base = rows.filter(r => !r.isAdminRow);
    if (key === 'all') return base.length;
    if (key === 'pending') return base.filter(r => r.certPending).length;
    if (key === 'mapped') return base.filter(r => r.erpBound).length;
    if (key === 'unmapped') return base.filter(r => !r.erpBound).length;
    if (key === 'merged') return base.filter(r => r.merged).length;
    if (key === 'auth') return base.filter(r => r.authorized).length;
    if (key === 'unauth') return base.filter(r => !r.authorized).length;
    if (key === 'hashandler') return base.filter(r => hasHandler(r)).length;
    if (key === 'nohandler') return base.filter(r => !hasHandler(r)).length;
    return 0;
  },
  // 诊断条文案：说清「少的那几个是谁、为什么不在列表里」，而不是只报一个数字差
  buildDiagText(diag, adminCount, warnOnly) {
    if (!diag || !diag.usersTotal) return '';
    const total = diag.usersTotal, shown = diag.usersShown;
    const adminNames = ((diag.excluded) || []).filter(function (x) { return x.reason === 'admin'; })
      .map(function (x) { return x.name; }).join('、');
    const gap = total - shown - adminCount;
    if (gap > 0) {
      return '注册账号共 ' + total + ' 个：客户 ' + shown + ' 个' +
        (adminCount ? '，管理员账号 ' + adminCount + ' 个（' + (adminNames || '未填资料') + '）' : '') +
        '，还有 ' + gap + ' 个查不到来源。在上方搜索框输入姓名 / 手机，可从云端补查出来。';
    }
    if (warnOnly) return '';
    return '注册账号共 ' + total + ' 个：客户 ' + shown + ' 个' +
      (adminCount ? '，另有管理员账号 ' + adminCount + ' 个（' + (adminNames || '未填资料') + '）不列入客户列表' : '') + '。';
  },
  // 点诊断条：把未列入的账号名单完整列出来，可一键复制
  showExcluded() {
    const ex = this.data.excluded || [];
    if (!ex.length) { wx.showToast({ title: '没有被排除的账号', icon: 'none' }); return; }
    const lines = ex.map(function (x, i) {
      return (i + 1) + '. ' + x.name + (x.phone ? '（' + x.phone + '）' : '') +
        ' —— ' + (x.reason === 'admin' ? '管理员账号' : '记录缺 openid');
    });
    const text = lines.join('\n');
    wx.showModal({
      title: '未列入客户列表的账号',
      content: text,
      confirmText: '复制名单',
      cancelText: '关闭',
      success(r) { if (r.confirm) copySimple(text, '名单已复制'); }
    });
  },

  /* ================= Tab / 筛选 ================= */
  switchTab(e) {
    const t = e.currentTarget.dataset.tab;
    if (t === this.data.tab) return;
    this.setData({ tab: t }, () => {
      this.applyFilter();
      const kw = (this.data.keyword || '').trim();
      // 「全部」栏两块列表都算：任意一块空着都触发云端补查
      const n = t === 'all'
        ? (this.data.regFiltered.length + this.data.archiveFiltered.length)
        : (t === 'reg' ? this.data.regFiltered.length : this.data.archiveFiltered.length);
      if (kw && n === 0) this.cloudSearch(kw);
    });
  },
  onKeyword(e) {
    const v = e.detail.value || '';
    this.setData({ keyword: v }, () => {
      this.applyFilter();
      const kw = v.trim();
      if (this._kwTimer) clearTimeout(this._kwTimer);
      if (!kw) return;
      // 本地翻不到才去云端查：避免每次输入都打一次云函数。
      // 本地列表本来就是 users 全集，本地没有 = 这一环漏了人（分页 / 缺字段），
      // 服务端按关键词正则兜底，把漏掉的那个人捞回来。
      this._kwTimer = setTimeout(() => {
        const n = this.data.tab === 'all'
          ? (this.data.regFiltered.length + this.data.archiveFiltered.length)
          : (this.data.tab === 'reg' ? this.data.regFiltered.length : this.data.archiveFiltered.length);
        if (n === 0) this.cloudSearch(kw);
      }, 600);
    });
  },
  // 服务端补查：本地列表漏人时的兜底通道（「曹骞这类注册用户在客户管理里看不见」）
  async cloudSearch(kw) {
    try {
      const res = await callFunction('customers', { action: 'list', kw: kw });
      if (!res || res.success === false) return;
      const users = res.users || res.orphanUsers || [];
      const have = {};
      this.data.regRows.forEach(function (r) { if (r.openid) have[r.openid] = 1; if (r.docId) have[r.docId] = 1; });
      const add = users.filter(function (u) { return !have[u.openid || ''] && !have[u.docId || '']; })
        .map(function (u) { return regRowOf(u, { cloudOnly: true }); });
      if (!add.length) return;
      const regRows = this.data.regRows.concat(add);
      const regCounts = {};
      const that = this;
      REG_FILTERS.forEach(function (f) { regCounts[f.key] = that.countReg(regRows, f.key); });
      this.setData({ regRows: regRows, counts: { archive: this.data.counts.archive, reg: regCounts, all: (this.data.counts.archive.all || 0) + (regCounts.all || 0) } });
      this.applyFilter();
      wx.showToast({ title: '云端补到 ' + add.length + ' 位', icon: 'none' });
    } catch (e) { /* 补查失败不打断搜索 */ }
  },
  // ===== 公司卡片聚合操作（v1.5.111）=====

  toggleCompany(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const cur = this.data.companyGroups[gi] || {};
    this.setData({ ['companyGroups[' + gi + ']._open']: !cur._open });
  },

  // 授权（公司级）：以最强档成员为模板打开授权面板，保存时应用到全部员工
  companyPerm(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const g = this.data.companyGroups[gi];
    if (!g || !g.members.length) return;
    // 模板取身份最高的成员（经销商 > 工程商 > 访客），降档要管理员自己手动改
    let tpl = g.members[0];
    (g.members || []).forEach((m) => {
      if ((ROLE_RANK[m.role] || 0) > (ROLE_RANK[tpl.role] || 0)) tpl = m;
    });
    const roleIndex = this.data.roles.indexOf(tpl.role);
    this.setData({
      editing: { kind: 'companyGroup', gi, company: g.company, name: '' },
      editRole: tpl.role || 'visitor',
      roleIndex: roleIndex < 0 ? 0 : roleIndex,
      editWholesale: !!tpl.wholesale,
      editBrands: (tpl.dealerBrands || []).slice(),
      editShowStock: !!tpl.showStock,
      editHint: '将把这套身份应用到「' + g.company + '」全部 ' + g.members.length + ' 名员工。'
    }, () => this.loadBrands());
  },

  // 合并 / 取消合并（公司级）：
  //   · 公司下已有员工合并过档案 → 按钮显示「取消合并」，逐一把他们的档案退回手动列表；
  //   · 否则进入合并流程（选已有手动客户 / 新建手动客户并合并）——
  //     不再要求「必须已有档案」，未合并的注册客户同样可以合并。
  async companyMerge(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const g = this.data.companyGroups[gi];
    if (!g || !g.members.length) return;
    const mergedMembers = (g.members || []).filter((x) => x.merged && x.archiveId);
    if (mergedMembers.length) {
      const { confirm } = require('../../utils/modal');
      const cr = await confirm({
        title: '取消合并',
        content: '只解除「' + g.company + '」下 ' + mergedMembers.length + ' 名员工与管理员客户档案的合并关系及对应 ERP 映射；\n档案退回「客户档案」列表，员工自己的公司档案与个人备注不受影响。确定取消合并？',
        confirmText: '取消合并'
      });
      if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
      wx.showLoading({ title: '取消合并中', mask: true });
      let okN = 0, failN = 0;
      for (const m of mergedMembers) {
        try {
          // 带上 openid：只解除这一位员工与手动档案的合并关系（同档案可能合并了多位员工）
          const res = await callFunction('customers', { action: 'unbindUser', id: m.archiveId, openid: m.openid });
          if (res && res.success !== false) okN++; else failN++;
        } catch (err) { failN++; }
      }
      wx.hideLoading();
      if (failN) wx.showModal({ title: '部分取消失败', content: '成功 ' + okN + ' 人，失败 ' + failN + ' 人，可重试。', showCancel: false });
      else wx.showToast({ title: '已取消合并 ' + okN + ' 人', icon: 'success' });
      this.refresh();
      return;
    }
    const m = (g.members || []).find((x) => x.openid && !x.noOpenid) || g.members[0];
    if (!m || !m.openid) { wx.showToast({ title: '该公司没有可合并的注册账号', icon: 'none' }); return; }
    this.startMergeReg({ currentTarget: { dataset: { openid: m.openid } } });
  },

  // 代客开单（公司级）：公司已映射 ERP 才可用。
  // 🚨 v1.5.146：公司卡成员全部来自注册客户行（regRows）；合并进来的手动档案已被移出 archiveRows，
  //    旧写法拿 archiveId 去 startFor 里查 archiveRows → 查不到直接 return → 点「代客开单」毫无反应
  //    （管理员真机反馈的「点击带客开单无反应」就是这个）。现在直接按成员注册行走 startForReg：
  //    ERP 绑定、授权档（价目口径）都在注册行上，且合并过档案的成员优先（代表这家客户）。
  companyFor(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const g = this.data.companyGroups[gi];
    if (!g) return;
    if (!g.erpBound) { wx.showToast({ title: '该公司未映射 ERP，不可开单', icon: 'none' }); return; }
    const ms = g.members || [];
    // 优先选「已绑 ERP 且合并过档案」的成员（开单门槛与公司卡 ERP 状态一致，合并档案信息最全）
    const pick = ms.find((x) => x.erpBound && x.archiveId && x.openid && !x.noOpenid) ||
      ms.find((x) => x.erpBound && x.openid && !x.noOpenid) ||
      ms.find((x) => x.archiveId && x.openid && !x.noOpenid) ||
      ms.find((x) => x.openid && !x.noOpenid) ||
      ms.find((x) => x.openid) || null;
    if (!pick || !pick.openid) {
      wx.showToast({ title: '该公司缺少可开单的注册账号', icon: 'none' });
      return;
    }
    this.startForReg({ currentTarget: { dataset: { openid: pick.openid } } });
  },

  // 删除（公司级）：一次确认后删除公司全部员工账号（档案与 ERP 绑定保留，接回逻辑同单个删除）
  async companyRemove(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const g = this.data.companyGroups[gi];
    if (!g || !g.members.length) return;
    const targets = g.members.filter((m) => m.openid && !m.noOpenid);
    if (!targets.length) { wx.showToast({ title: '该公司没有可删除的注册账号', icon: 'none' }); return; }
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '删除公司全部员工',
      content: '⚠️ 将删除「' + g.company + '」的 ' + targets.length + ' 名员工的登录账号、价目授权与客户备注，不可恢复：\n' +
        '· 他们下次打开小程序会重新注册成新访客\n' +
        '· 客户档案与 ERP 客户绑定会保留，重新注册后自动接回\n' +
        '· 已下的订单、报价单不受影响\n\n确定删除？',
      confirmText: '确认删除'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    wx.showLoading({ title: '删除中', mask: true });
    let okN = 0, failN = 0;
    for (const m of targets) {
      try {
        const res = await callFunction('customers', { action: 'deleteUser', openid: m.openid });
        if (res && res.success !== false) okN++; else failN++;
      } catch (err) { failN++; }
    }
    wx.hideLoading();
    if (failN) wx.showModal({ title: '部分删除失败', content: '成功 ' + okN + ' 人，失败 ' + failN + ' 人，可重试失败的部分。', showCancel: false });
    else wx.showToast({ title: '已删除 ' + okN + ' 名员工', icon: 'success' });
    this.refresh();
  },

  // 员工行：删除（复用单个删除的确认与云端链路）
  memberRemove(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const mi = Number(e.currentTarget.dataset.oi);
    const m = ((this.data.companyGroups[gi] || {}).members || [])[mi];
    if (!m) return;
    this.removeReg({ currentTarget: { dataset: { openid: m.openid } } });
  },

  // 员工行：个人备注（v1.5.119）—— 备注是对这位员工本人的，存在 users.staffRemark 上，
  // 与公司档案的 note / 合并备注无关；没合并档案也能写。
  memberNote(e) {
    const gi = Number(e.currentTarget.dataset.gi);
    const mi = Number(e.currentTarget.dataset.oi);
    const m = ((this.data.companyGroups[gi] || {}).members || [])[mi];
    if (!m) return;
    if (!m.openid) { wx.showToast({ title: '该员工缺少登录标识，暂不能写备注', icon: 'none' }); return; }
    this.setData({
      staffNoteOpen: true,
      staffNoteOpenid: m.openid,
      staffNoteName: m.nick || m.displayName || m.name || '该员工',
      staffNoteText: m.staffRemark || '',
      staffNoteSaving: false
    });
  },
  closeStaffNote() { this.setData({ staffNoteOpen: false, staffNoteSaving: false }); },
  onStaffNoteInput(e) { this.setData({ staffNoteText: e.detail.value || '' }); },
  async saveStaffNote() {
    if (this.data.staffNoteSaving) return;
    const openid = this.data.staffNoteOpenid;
    if (!openid) return;
    const remark = String(this.data.staffNoteText || '').trim().slice(0, 200);
    this.setData({ staffNoteSaving: true });
    try {
      const res = await callFunction('customers', { action: 'saveStaffRemark', openid: openid, remark: remark });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      // 先就地更新当前分组，列表即时反映，再刷新兜底
      const groups = (this.data.companyGroups || []).map((g) => Object.assign({}, g, {
        members: (g.members || []).map((m) => (m.openid === openid ? Object.assign({}, m, { staffRemark: remark }) : m))
      }));
      this.setData({ companyGroups: groups, staffNoteOpen: false, staffNoteSaving: false });
      wx.showToast({ title: remark ? '备注已保存' : '备注已清空', icon: 'success' });
      this.refresh();
    } catch (err) {
      this.setData({ staffNoteSaving: false });
      wx.showModal({ title: '保存失败', content: String((err && err.message) || err), showCancel: false });
    }
  },

  toggleNote(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const isReg = e.currentTarget.dataset.tab === 'reg';
    const arr = isReg ? this.data.regFiltered : this.data.archiveFiltered;
    const cur = arr[idx] || {};
    this.setData({ [(isReg ? 'regFiltered[' : 'archiveFiltered[') + idx + ']._open']: !cur._open });
  },
  // 删除注册客户（users 记录）：他下次打开小程序会重新注册成新访客。
  // 🚨 警示要写足：登录账号、授权、备注一起没，且不可撤销。
  async removeReg(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    if (op.noOpenid) { wx.showToast({ title: '该记录缺 openid，无法删除', icon: 'none' }); return; }
    const who = op.displayName || op.company || op.nick || '该客户';
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '删除注册客户',
      content: '⚠️ 删除「' + who + '」后不可恢复：\n' +
        '· 他的登录账号、价目授权、客户备注会一起清除\n' +
        '· 下次打开小程序会重新注册成新访客，需要重新授权才能看价\n' +
        '· 已下的订单、报价单不受影响（按 openid 独立保存）\n' +
        (op.merged ? '· 他的客户档案与 ERP 客户绑定会保留，重新注册后自动接回（只需重新授权价目）\n' : '') +
        '\n确定删除？',
      confirmText: '确认删除'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    wx.showLoading({ title: '删除中' });
    try {
      const res = await callFunction('customers', { action: 'deleteUser', openid: op.openid });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '删除失败');
      wx.showToast({ title: res.archivesKept ? '已删除 · 档案保留' : '已删除', icon: 'success' });
      this.refresh();
    } catch (err) {
      wx.hideLoading();
      wx.showModal({ title: '删除失败', content: String((err && err.message) || err), showCancel: false });
    }
  },
  onArchSegment(e) {
    const seg = e.currentTarget.dataset.seg;
    this.setData({ archSegment: seg });
    this.applyFilter();
  },
  onRegSegment(e) {
    const seg = e.currentTarget.dataset.seg;
    this.setData({ regSegment: seg });
    this.applyFilter();
  },
  applyFilter() {
    // 关键词匹配统一走 utils/customerMatch（含认证申请字段）。
    // ⚠️ 别在这里另写一份 —— 两份字段清单一定会漂，漂了就是「搜不到人」。
    // v1.5.97「全部」栏：reg / archive 两栏都计算（各带自己的分段筛选），一个页面同看两类客户。
    const kw = (this.data.keyword || '').trim();
    const kwMatch = function (r) { return customerMatchKeyword(r, kw); };
    const patch = {};
    if (this.data.tab === 'archive' || this.data.tab === 'all') {
      const seg = this.data.archSegment || 'all';
      const match = function (r) {
        switch (seg) {
          case 'mapped': return r.erpBound;
          case 'unmapped': return !r.erpBound;
          case 'auth': return r.authorized;
          case 'unauth': return !r.authorized;
          case 'hashandler': return hasHandler(r);
          case 'nohandler': return !hasHandler(r);
          default: return true;
        }
      };
      const segRows = this.data.archiveRows.filter(match);
      const shown = segRows.filter(kwMatch);
      patch.archiveFiltered = shown;
      // 关键词挡掉了本分栏多少条：空列表时用它说清「不是没有，是被搜索挡住」
      patch.archKwHidden = kw ? (segRows.length - shown.length) : 0;
    }
    if (this.data.tab === 'reg' || this.data.tab === 'all') {
      const seg = this.data.regSegment || 'all';
      const match = function (r) {
        switch (seg) {
          case 'mapped': return r.erpBound;
          case 'unmapped': return !r.erpBound;
          case 'pending': return r.certPending;
          case 'merged': return r.merged;
          case 'auth': return r.authorized;
          case 'unauth': return !r.authorized;
          case 'hashandler': return hasHandler(r);
          case 'nohandler': return !hasHandler(r);
          default: return !r.isAdminRow;
        }
      };
      const segRows = this.data.regRows.filter(match);
      const shown = segRows.filter(kwMatch);
      patch.regFiltered = shown;
      patch.companyGroups = buildCompanyGroups(shown);
      patch.regKwHidden = kw ? (segRows.length - shown.length) : 0;
    }
    this.setData(patch);
  },
  // 清除搜索：空态里给的出口。搜索词是「上次留下的」时候，人会被挡在列表外面却看不出来。
  clearKeyword() {
    if (!this.data.keyword) return;
    this.setData({ keyword: '' }, () => this.applyFilter());
  },
  // 点顶部「待认证 N」徽标：直接落到待认证分栏并清空搜索词。
  // 🚨 必须清关键词：徽标数字是**全量口径**，带着搜索词进分栏会出现「有 1 条却空空如也」。
  gotoPending() {
    this.setData({ tab: 'reg', regSegment: 'pending', keyword: '' }, () => this.applyFilter());
  },

  /* ================= 手动新增客户：新增 / 编辑 ================= */
  // 手动列表里只剩「未合并」的档案，全部字段都由管理员维护（没有注册用户资料来覆盖它）。
  openAdd() { this.setData({ showForm: true, editingLinked: false, form: Object.assign({}, EMPTY_FORM) }); },
  openEdit(e) {
    const c = this.data.archiveRows.find(x => x._id === e.currentTarget.dataset.id);
    if (!c) return;
    this.setData({ showForm: true, editingLinked: false, form: {
      id: c._id,
      company: c.company || '',
      name: c.name || '',
      alias: c.alias || '',
      phone: c.phone || '',
      address: c.address || '', note: c.note || '',
      erpBtypeid: c.erpBtypeid || '', erpName: c.erpName || '', erpCode: c.erpCode || '',
      // 经手人一并带进表单：管理员**不改绑定**直接保存时，这份值会原样提交回去，
      // 不会被 customers.save 的「未传则不动」逻辑误清，也不会平白丢失业绩归属。
      // '0' 是旧版误记的脏值 → 表单里显示为空，保存即修复。
      erpEtypeid: isRealEtype(c.erpEtypeid) ? c.erpEtypeid : '', erpEtypeName: isRealEtype(c.erpEtypeName) ? c.erpEtypeName : '',
      linkOpenid: ''
    }, etypeWarn: false });
    // 已存编号对照职员表核一遍：不在表里（比如当时手填错了）→ 提示重选，
    // 不拦保存（也许 ERP 网络不好），保存时云端还会再拦一次。
    const that = this;
    const savedId = this.data.form.erpEtypeid;
    if (savedId) {
      this.loadEtypes(false).then(function (list) {
        if (!list.length) return; // 拉不到不误报
        const hit = list.find(function (x) { return x.etypeid === savedId; });
        if (!hit || hit.stop) {
          that.setData({ etypeWarn: true, 'form.erpEtypeName': hit ? that.data.form.erpEtypeName : '' });
        }
      });
    }
  },
  closeForm() { this.setData({ showForm: false }); },
  noop() {},
  onField(e) { this.setData({ ['form.' + e.currentTarget.dataset.field]: e.detail.value }); },

  // 搜索管家婆客户档案：erpApi queryCustomer（管理员）
  //
  // 公司名与 ERP 档案名常常对不上（「深圳市XX科技有限公司」↔「XX科技」），
  // 所以点进来先弹一个**可编辑的输入框**：默认带出公司名称，管理员可以改成 ERP 里的叫法再搜；
  // 清空不填就退回用公司名称（需求：不填默认为公司名称）。
  async pickErp() {
    const f = this.data.form;
    const that = this;
    if (f.erpBtypeid) {
      const items = [
        '当前已绑定：' + (f.erpName || f.erpBtypeid) + (f.erpCode ? '（' + f.erpCode + '）' : '')
          + (f.erpEtypeid ? ' · 经手人 ' + (f.erpEtypeName || f.erpEtypeid) : ' · 无经手人'),
        '重新搜索（可改关键词）',
        '手动清除绑定'
      ];
      wx.showActionSheet({
        itemList: items,
        success(r) {
          if (r.tapIndex === 0) return;
          // 清除绑定必须把经手人一起清掉：只清 btypeid/name/code 会留下一个
          // 指向「上一个 ERP 客户」的经手人，接着换绑新客户就串了业绩。
          if (r.tapIndex === 2) { that.setData({ 'form.erpBtypeid': '', 'form.erpName': '', 'form.erpCode': '', 'form.erpEtypeid': '', 'form.erpEtypeName': '' }); return; }
          that.askErpKeyword(f.erpName || f.company);
        },
        fail() {}
      });
      return;
    }
    this.askErpKeyword(f.company);
  },

  // 弹出可编辑的搜索框：content 预填默认关键词，placeholder 说明「留空用公司名」。
  askErpKeyword(defaultKw) {
    const that = this;
    wx.showModal({
      title: '搜索管家婆客户',
      content: String(defaultKw || ''),
      editable: true,
      placeholderText: 'ERP 客户名 / 编号，留空用公司名称',
      confirmText: '搜索',
      cancelText: '取消',
      success(r) {
        if (!r.confirm) return;
        let kw = String((r && r.content) || '').trim();
        if (!kw) kw = String((that.data.form.company || '')).trim(); // 不填 → 默认公司名
        if (!kw) { wx.showToast({ title: '请填公司名', icon: 'none' }); return; }
        that.searchErp(kw);
      },
      fail() {}
    });
  },
  async searchErp(kw) {
    const that = this;
    kw = (kw || '').trim();
    if (!kw) { wx.showToast({ title: '先填公司名再搜索', icon: 'none' }); return; }
    // 🚨 不能同步直调 erpApi（建会话 + 查档案必然撞 wx.cloud.callFunction 的 3 秒上限 -504003），
    //    走 driveJob 后台接力：建会话一步、查询一步，每步都远小于 3 秒。
    // 🚨 也不用 showLoading({mask:true})：会锁死整页，用户以为卡死（项目铁律）。
    let hits = [];
    let errMsg = '';
    let locked = false;
    try {
      const out = await driveJob({
        type: 'custQuery',
        payload: { keyword: kw },
        maxSteps: 8,
        stepDelay: 150,
        onProgress(p) {
          wx.showLoading({ title: String(p.progress || '搜索中…').slice(0, 14) });
        }
      });
      if (!out || !out.ok) {
        errMsg = (out && out.errMsg) || (((out && out.log) || []).join('\n')) || '搜索失败';
        locked = !!(out && out.result && out.result.locked);
      } else {
        hits = (out.result && out.result.list) || [];
      }
    } catch (e) { errMsg = String((e && e.message) || e); }
    wx.hideLoading();
    if (errMsg) {
      // 失败原因必须说得清：ERP 没配好 / 登不上 与「真的没这个客户」是两回事，不能都叫「没搜到」
      wx.showModal({
        title: locked ? 'ERP 账号已锁定' : '搜索 ERP 失败',
        content: errMsg + (locked ? '\n\n请在管家婆网页端确认账号解锁后再试。' : '\n\n请到「ERP 对接」检查账号配置与网络；配置正常仍失败请截图发技术。'),
        showCancel: false
      });
      return;
    }
    if (!hits.length) {
      // 红线：未绑定 ERP 客户的档案**禁止开单**，所以不能再提示「开单时会按公司名自动搜索」
      wx.showModal({
        title: '没搜到',
        content: 'ERP 里没有搜到「' + kw + '」相关的客户。\n\n公司名与 ERP 档案名常常不完全一致，可以换个叫法（简称 / 编号）再试。\n\n可以先保存档案（暂不绑定），但没有绑定 ERP 客户的档案不能开单到 ERP。',
        cancelText: '关闭',
        confirmText: '换关键词',
        success(r) { if (r && r.confirm) that.askErpKeyword(kw); },
        fail() {}
      });
      return;
    }
    // ⚠️ wx.showActionSheet 的 itemList 最多 6 项：命中项最多取 4 条，
    //    剩下两个位置留给「换个关键词」和「清除绑定」（超过 6 项会直接进 fail、一片空白）。
    const max = Math.min(hits.length, 4);
    // 候选里把「该 ERP 客户档案指定的经手人」一并标出来：管理员选的就是「这单的业绩算谁」，
    // 光看客户名选完再回表单看经手人是两步，容易选错。
    const items = hits.slice(0, max).map(h => (h.code ? h.code + ' · ' : '') + (h.name || '')
      + (h.etypeid ? '（经手人 ' + (h.etypeName || h.etypeid) + '）' : ''));
    items.push('换个关键词搜索');
    items.push('手动清除绑定');
    wx.showActionSheet({
      itemList: items,
      success(r) {
        if (r.tapIndex === max) { that.askErpKeyword(kw); return; }
        if (r.tapIndex > max) {
          that.setData({ 'form.erpBtypeid': '', 'form.erpName': '', 'form.erpCode': '', 'form.erpEtypeid': '', 'form.erpEtypeName': '' });
          return;
        }
        const h = hits[r.tapIndex];
        // 绑定 ERP 客户 = 同时把「这家客户的经手人」读回来存下。
        // 🚨 这是整条「业绩跟客户走」链路的**唯一入口**：ERP 的自动带出发生在前端 JS 里
        //    （goodpage.js，我们拿不到那份源码），走接口开单必须自己把经手人提交上去，
        //    所以只能在绑定时从 ERP 档案读回来、落到客户档案/映射表上。
        that.setData({
          'form.erpBtypeid': h.btypeid || '',
          'form.erpName': h.name || '',
          'form.erpCode': h.code || '',
          'form.erpEtypeid': h.etypeid || '',
          'form.erpEtypeName': h.etypeName || ''
        });
        wx.showToast({
          title: h.etypeid
            ? '已选，经手人 ' + (h.etypeName || h.etypeid)
            : '已选（该客户在 ERP 里没设经手人）',
          icon: 'none'
        });
      },
      fail() {}
    });
  },

  async save() {
    if (this.data.saving) return;
    const f = this.data.form;
    if (!f.company.trim()) { wx.showToast({ title: '请填写公司名称', icon: 'none' }); return; }
    this.setData({ saving: true });
    try {
      const res = await callFunction('customers', Object.assign({ action: 'save' }, f));
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      this.setData({ showForm: false });
      // 来自「未建档用户」的建档：保存后自动关联登录用户（关联会触发建档信息→备注同步）
      if (f.linkOpenid && res.id) {
        try { await callFunction('customers', { action: 'linkUser', id: res.id, openid: f.linkOpenid }); } catch (e) {}
      }
      wx.showToast({ title: '已保存', icon: 'success' });
      this.refresh();
    } catch (e) {
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    } finally { this.setData({ saving: false }); }
  },

  async remove(e) {
    const id = e.currentTarget.dataset.id;
    const c = this.data.archiveRows.find(x => x._id === id);
    if (!c) return;
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({ title: '删除客户', content: '删除「' + c.company + ' · ' + c.name + '」？不影响其订单记录。', confirmText: '删除' });
    if (!cr.ok) return;
    try {
      const res = await callFunction('customers', { action: 'remove', id: id });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '删除失败');
      wx.showToast({ title: '已删除', icon: 'success' });
      this.refresh();
    } catch (err) { wx.showToast({ title: String((err && err.message) || err), icon: 'none' }); }
  },

  /* ================= 合并：建档客户 → 选注册用户 ================= */
  async openLink(e) {
    const id = e.currentTarget.dataset.id;
    this.setData({ showUsers: true, linkingId: id, users: [], shownUsers: [], userKeyword: '', loadingUsers: true });
    try {
      const res = await callFunction('adminGetUsers', {});
      const list = ((res && res.list) || []).map(u => ({
        openid: u.openid,
        label: (u.company || '无公司') + ' · ' + (u.name || u.nickName || '未填姓名') + (u.phone ? ' · ' + u.phone : '')
      }));
      this.setData({ users: list, shownUsers: list, loadingUsers: false });
    } catch (err) {
      this.setData({ loadingUsers: false });
      wx.showModal({ title: '读取用户失败', content: String((err && err.message) || err), showCancel: false });
    }
  },
  closeLink() { this.setData({ showUsers: false }); },
  onUserKeyword(e) {
    const kw = (e.detail.value || '').trim().toLowerCase();
    this.setData({ userKeyword: e.detail.value, shownUsers: this.data.users.filter(function (u) {
      return !kw || u.label.toLowerCase().indexOf(kw) >= 0;
    }) });
  },
  // 手动客户 → 合并进注册用户。合并后：
  //   · 这条档案从「手动新增客户」列表消失（只留在注册客户列表）
  //   · 手动填的公司 / 姓名 / 手机 / 地址 / 备注 / ERP 客户 转成该注册用户的备注
  //   · 该注册用户自动获得价目授权（已合并 ⇒ 已授权；档案预设了价目就用预设值）
  async doLink(e) {
    const openid = e.currentTarget.dataset.openid;
    if (!openid || !this.data.linkingId) return;
    const arch = this.data.archiveRows.find(x => x._id === this.data.linkingId);
    const target = this.data.regRows.find(x => x.openid === openid);
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '合并到注册客户',
      content: '把「' + ((arch && arch.company) || '该客户') + '」合并到「'
        + ((target && target.displayName) || '该注册用户') + '」。\\n\\n合并后：手动列表里不再显示这条档案，手动填的信息转成该注册客户的备注，并自动为其开通价目授权。',
      confirmText: '合并'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    try {
      const res = await callFunction('customers', { action: 'linkUser', id: this.data.linkingId, openid: openid });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '关联失败');
      this.setData({ showUsers: false });
      const auth = res.autoAuth && res.autoAuth.applied ? '，已自动开通「' + (res.autoAuth.role === 'dealer' ? '经销商' : '工程商') + '」价目' : '';
      wx.showToast({ title: '已合并' + auth, icon: 'success', duration: 2500 });
      this.refresh();
    } catch (err) {
      wx.showModal({ title: '合并失败', content: String((err && err.message) || err), showCancel: false });
    }
  },
  async unbind(e) {
    const id = e.currentTarget.dataset.id;
    try {
      const res = await callFunction('customers', { action: 'unbindUser', id: id });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '操作失败');
      wx.showToast({ title: '已解除关联', icon: 'success' });
      this.refresh();
    } catch (err) { wx.showToast({ title: String((err && err.message) || err), icon: 'none' }); }
  },

  /* 经手人（业绩归属）手动设置入口 v1.5.88 移除：经手人统一从 ERP 抓取（同步经手人） */

  /* ================= 经手人选人弹层（职员表数据源，杜绝手填错编号） ================= */
  // 2026-10-15 用户实测：手填错编号也能保存，直到开单 ERP 才报「对不上职员」。
  // 正解 = 只能从 ERP 职员表（etypeList）里选；编号姓名一起带出，想填错都难。
  // 云端另有职员表快照校验兜底（save/saveHandler/batchSave 三处 + 开单前一处）。
  async loadEtypes(force) {
    if (this._etypeAll && this._etypeAll.length && !force) return this._etypeAll;
    this.setData({ etypeLoading: true, etypeErr: '', etypeNote: '' });
    try {
      let res = await erpApiEtypeList();
      let list = (res && res.list) || [];
      const noteOf = (r) => {
        if (!r || !r.erpUnavailable) return '';
        return String(r.note || '') ||
          ('管家婆这个账号读不到「职员档案」，已改为列出客户档案上用过的经手人（编号来自 ERP 客户资料）。'
            + '要选更多职员，请到管家婆「基本信息 → 职员」确认有在职职员，并给该账号开「职员档案」查看权限。');
      };
      if (!list.length || (res && res.stale)) {
        // 快照空/过期：现拉一次（分页，可能几秒）
        const fresh = await erpApiEtypeRefresh();
        // 云端 errMsg 必须透出来（账号锁定/超时/没配账号各是不同的事），
        // 别再一律糊成「拉取为空」。见 admin/erp.js 同款注释。
        if (fresh && fresh.success === false) {
          throw new Error(String(fresh.errMsg || '同步职员列表失败，请稍后重试'));
        }
        list = (fresh && fresh.list) || [];
        const note = noteOf(fresh);
        if (list.length) {
          if (note) this.setData({ etypeNote: note });
        } else {
          const n = Number(fresh && fresh.rows) || 0;
          const keys = ((fresh && fresh.rawKeys) || []).join('、');
          throw new Error(n
            ? ('管家婆职员表查到 ' + n + ' 行，但认不出「职员编号」那一列。ERP 返回的列名：' + (keys || '（空）') + '。请把这行文字发给开发。')
            : '管家婆职员表一行都没查到，客户档案上也没有经手人可参考。请确认「基本信息 → 职员」里已有在职职员，且该账号有「职员档案」查看权限。');
        }
      } else {
        const note = noteOf(res);
        if (note) this.setData({ etypeNote: note });
      }
      this._etypeAll = list;
      return list;
    } catch (err) {
      this.setData({ etypeErr: String((err && err.message) || err) });
      return [];
    } finally { this.setData({ etypeLoading: false }); }
  },
  filterEtypeOptions() {
    const kw = String(this.data.etypeKeyword || '').trim().toLowerCase();
    const all = this._etypeAll || [];
    const hit = all.filter(function (e) {
      if (!kw) return true;
      return String(e.etypeName || '').toLowerCase().indexOf(kw) >= 0
        || String(e.etypeid || '').toLowerCase().indexOf(kw) >= 0;
    });
    // 在职的排前面，停用的排后面并标注（选人时就不该选停用的）
    hit.sort(function (a, b) { return (a.stop || 0) - (b.stop || 0); });
    this.setData({ etypeOptions: hit.slice(0, 100) }); // 最多渲染 100 行，防长列表卡顿
  },
  async openEtypePicker(e) {
    const target = e.currentTarget.dataset.target || 'edit';
    this.setData({ showEtypePicker: true, etypeTarget: target, etypeKeyword: '', etypeOptions: [] });
    const list = await this.loadEtypes(false);
    if (list.length) this.filterEtypeOptions();
  },
  closeEtypePicker() { this.setData({ showEtypePicker: false, etypeKeyword: '', etypeOptions: [] }); },
  onEtypeKeyword(e) { this.setData({ etypeKeyword: e.detail.value }); this.filterEtypeOptions(); },
  async onEtypeRefresh() {
    const list = await this.loadEtypes(true);
    if (list.length) this.filterEtypeOptions();
    else wx.showToast({ title: this.data.etypeErr || '刷新失败', icon: 'none' });
  },
  pickEtype(e) {
    const { id, name, stop } = e.currentTarget.dataset;
    if (stop) { wx.showToast({ title: '该职员已停用，请选在职职员', icon: 'none' }); return; }
    this.setData({ 'form.erpEtypeid': id, 'form.erpEtypeName': name || id, etypeWarn: false });
    this.closeEtypePicker();
  },
  clearEtypePick() {
    this.setData({ 'form.erpEtypeid': '', 'form.erpEtypeName': '', etypeWarn: false });
    this.closeEtypePicker();
  },

  /* ================= 经手人总览（已映射 / 未映射两组名单） ================= */
  async openEtypeOverview() {
    this.setData({ showEtypeOverview: true, etypeOverview: { used: [], unused: [], loading: true } });
    const list = await this.loadEtypes(false);
    if (!list.length) {
      this.setData({ etypeOverview: { used: [], unused: [], loading: false } });
      return;
    }
    // 客户侧「实际在用」的编号 → 名下客户清单（档案 + 注册客户都算，去重）
    const byId = {};
    const addCust = (eid, label) => {
      const id = String(eid || '').trim();
      if (!id || !isRealEtype(id)) return;
      if (!byId[id]) byId[id] = [];
      byId[id].push(label);
    };
    (this.data.archiveRows || []).forEach(function (c) { addCust(c.erpEtypeid, c.company || c.name || ''); });
    (this.data.regRows || []).forEach(function (c) { if (!c.isAdminRow) addCust(c.erpEtypeid, c.displayName || c.company || c.name || ''); });
    const used = []; const unused = [];
    list.forEach(function (e) {
      const custs = byId[e.etypeid] || [];
      const row = {
        etypeid: e.etypeid,
        etypeName: e.etypeName || e.etypeid,
        stop: !!e.stop,
        count: custs.length,
        customers: custs.slice(0, 8).join('、') + (custs.length > 8 ? ' 等' + custs.length + '家' : '')
      };
      (custs.length ? used : unused).push(row);
    });
    used.sort(function (a, b) { return b.count - a.count; });
    this.setData({ etypeOverview: { used: used, unused: unused, loading: false } });
  },
  closeEtypeOverview() { this.setData({ showEtypeOverview: false }); },

  /* ================= 合并：注册用户 → 选已有建档客户 / 新建建档客户 ================= */
  startMergeReg(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    const that = this;
    // 已合并过的注册客户不需要再合并，给「取消合并」把它退回手动列表
    if (op.merged) {
      wx.showActionSheet({
        itemList: ['取消合并（退回手动客户）'],
        success() { that.unmerge(e); },
        fail() {}
      });
      return;
    }
    wx.showActionSheet({
      itemList: ['合并到已有手动客户', '新建手动客户并合并'],
      success(r) {
        if (r.tapIndex === 0) that.openArchivePick(op.openid);
        else that.openOrphan(e); // 新建建档客户并关联（建档公司名会写入注册用户备注）
      },
      fail() {}
    });
  },
  openArchivePick(openid) {
    const list = this.data.archiveRows.map(function (a) {
      // 账号已注销的档案（linkedMissing）照样能合并给别人：合并会覆盖 linkedOpenid
      return { _id: a._id, company: a.company, name: a.name, linked: !!a.linkedOpenid && !a.linkedMissing, linkedOpenid: a.linkedOpenid };
    });
    this.setData({ showArchives: true, archPickOpenid: openid, archPickList: list, archPickShown: list, archPickKeyword: '', loadingArchives: false });
  },
  closeArchivePick() { this.setData({ showArchives: false }); },
  onArchPickKeyword(e) {
    const kw = (e.detail.value || '').trim().toLowerCase();
    this.setData({ archPickKeyword: e.detail.value, archPickShown: this.data.archPickList.filter(function (a) {
      return !kw || ((a.company + a.name).toLowerCase().indexOf(kw) >= 0);
    }) });
  },
  async doArchiveLink(e) {
    const archiveId = e.currentTarget.dataset.id;
    const openid = this.data.archPickOpenid;
    if (!archiveId || !openid) return;
    try {
      const res = await callFunction('customers', { action: 'linkUser', id: archiveId, openid: openid });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '合并失败');
      this.setData({ showArchives: false });
      wx.showToast({ title: '已合并', icon: 'success' });
      this.refresh();
    } catch (err) {
      wx.showModal({ title: '合并失败', content: String((err && err.message) || err), showCancel: false });
    }
  },

  /* ================= 代客开单 ================= */
  // 红线不变：只有「ERP 映射成功」的客户才能在 ERP 开单（未映射开单会走模糊搜索、开错人）。
  // 手动客户与注册客户两条入口，判据各自读自己那条数据，不再互相绕。
  startFor(e) {
    const id = e.currentTarget.dataset.id;
    const c = this.data.archiveRows.find(x => x._id === id);
    if (!c) {
      // v1.5.146：已合并进注册账号的档案不在 archiveRows（手动列表只剩未合并的），
      // 旧写法直接 return → 按钮点了没任何反应。这里转按注册客户行开单，仍找不到才明确提示。
      const reg = this.data.regRows.find(x => x.archiveId && x.archiveId === id && x.openid && !x.isAdminRow);
      if (reg) { this.startForReg({ currentTarget: { dataset: { openid: reg.openid } } }); return; }
      wx.showToast({ title: '未找到该客户资料，请刷新后重试', icon: 'none' });
      return;
    }
    if (!c.erpBound) {
      wx.showModal({
        title: '不能开单到 ERP',
        content: '该客户还没绑定 ERP 客户。\n只有映射成功的客户才能在 ERP 开单（否则只能模糊搜索，容易开错人）。\n请先在「编辑客户」里绑定 ERP 客户，再开单。',
        showCancel: false
      });
      return;
    }
    this.goOrderFor({
      customerId: c._id, company: c.company || '', name: c.name || '',
      phone: c.phone || '', address: c.address || '', erpBtypeid: c.erpBtypeid || '',
      // ERP 名优先显示：管理员在首页/购物车横幅上要一眼确认「这张单开到 ERP 的哪个人」，
      // 档案里的公司名和 ERP 档案名不一致时，看公司名是核对不出来的。
      erpName: c.erpName || c.erpShowName || '', erpCode: c.erpCode || '',
      // 该档案若已关联注册用户，带上 openid：客户没在档案里填地址时，
      // 下单页可以回落到「他自己维护的地址簿」里的默认地址。
      openid: c.linkedOpenid || '',
      // v1.3.55 代客价目口径：**带上这个客户自己的授权档**。
      // 不带的话价格会按管理员本人取（管理员直通三档→取最低=经销商价），
      // 于是代客看到的价和客户自己进来看到的价不一样，同一张单两个价。
      priceRole: c.permRole || 'visitor',
      // 🚨 经销商/工程商本就兼有成本价权限（与云端 login 同口径），
      //    不能只看档案上的 permWholesale 标记，否则代客会丢掉成本价。
      priceWholesale: !!c.permWholesale || c.permRole === 'dealer' || c.permRole === 'wholesaler',
      priceDealer: (c.permRole || '') === 'dealer',
      priceBrands: (c.permBrands || []).slice()
    });
  },
  startForReg(e) {
    const oid = e.currentTarget.dataset.openid;
    const op = oid ? this.data.regRows.find(x => x.openid === oid) : null;
    if (!op) {
      wx.showToast({ title: '未找到该注册客户，请刷新后重试', icon: 'none' });
      return;
    }
    if (!op.erpBound) {
      wx.showModal({
        title: '不能开单到 ERP',
        content: '该注册客户还没绑定 ERP 客户。\n只有映射成功的客户才能在 ERP 开单（否则只能模糊搜索，容易开错人）。\n请先到「编辑 / 合并建档」里绑定 ERP 客户，再开单。',
        showCancel: false
      });
      return;
    }
    this.goOrderFor({
      customerId: op.archiveId || '', company: op.company || '', name: op.name || '',
      nick: op.nick || '', phone: op.phone || '', address: '', erpBtypeid: op.erpBtypeid || '',
      // ERP 名优先显示（同 startFor）：注册客户常常只有微信昵称，看昵称无法核对 ERP 开给谁
      erpName: op.erpName || op.erpShowName || '', erpCode: op.erpCode || '',
      openid: op.openid || '',
      // v1.3.55 代客价目口径：同 startFor，必须带**这个注册客户**的授权档，
      // 否则管理员代客下单会用自己（管理员→经销商价）的口径出价。
      priceRole: op.role || 'visitor',
      // 同上：经销商角色自带成本价权限
      priceWholesale: !!op.wholesale || op.role === 'dealer' || op.role === 'wholesaler',
      priceDealer: (op.role || '') === 'dealer',
      priceBrands: (op.dealerBrands || []).slice()
    });
  },
  // 代客开单 = 记住「现在替谁下单」，然后去首页选货。
  // 🚨 以前只 setStorage + switchTab，首页**没有任何提示**，管理员看到的只是「跳到了产品列表」，
  //    根本不知道有没有生效（还会以为报错了）。现在：先弹一句明确反馈，首页顶部再常驻一条横幅。
  goOrderFor(info) {
    // 🚨 显示名优先级：**ERP 客户名 > 公司 > 微信昵称 > 姓名 > 手机号**。
    //    ① 注册客户（只登录过、没填公司名）以前 company / name 都是空 → 横幅显示成「· 」；
    //    ② 更关键的是：ERP 开单是按 ERP 档案名开出去的，档案名与公司名不一致时，
    //       横幅显示公司名，管理员核对不出「这张单到底开给了 ERP 的谁」→ 必须优先显示 ERP 名。
    //    两者不一致时把档案名降级为副标题（sub），既能核对又不会丢信息。
    const erpName = info.erpName || info.erpShowName || '';
    const localName = info.company || info.nick || info.name || info.phone || '该客户';
    const title = erpName || localName;
    const sub = (erpName && localName && localName !== erpName) ? localName : '';
    const payload = Object.assign({}, info, {
      title: title, sub: sub, erpName: erpName, titleFromErp: !!erpName,
      // v1.3.55：把「按哪档价在算」写成一句人话挂到横幅上。
      // 口径必须与 utils/auth.getPriceCtx 完全一致，否则横幅说一套、实际算另一套。
      priceNote: priceNoteOf(info)
    });
    wx.setStorageSync('adminFor', payload);
    const who = title;
    wx.showToast({ title: '代客开单：' + who, icon: 'none', duration: 2500 });
    tabHost.goTab('index', {
      fail() { wx.showToast({ title: '跳转首页失败，请从底部「产品」进入', icon: 'none' }); }
    });
  },

  /* ================= 注册用户建档并合并（手动档案并到注册客户身上） ================= */
  // 从这里建的档案保存后会立刻 linkUser → 档案从手动列表消失，信息转成注册客户备注。
  openOrphan(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    this.setData({ showForm: true, editingLinked: false, form: Object.assign({}, EMPTY_FORM, {
      // 认证申请里的公司名通常比注册资料更准（申请人专门填过），优先用它建档
      company: op.company || op.certCompany || op.nick || '', name: op.name || op.certName || '', phone: op.phone || op.certPhone || '', linkOpenid: op.openid
    }) });
  },
  // 取消合并：把档案从注册用户身上摘下来，档案重新回到「手动新增客户」列表。
  async unmerge(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op || !op.archiveId) return;
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '取消合并',
      content: '只解除「' + (op.displayName || op.company || op.name || '该客户') + '」与管理员客户档案的合并关系及对应 ERP 映射；\n档案退回「客户档案」列表，员工自己的公司档案和个人备注不受影响。确定？',
      confirmText: '取消合并'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    try {
      const res = await callFunction('customers', { action: 'unbindUser', id: op.archiveId, openid: op.openid });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '操作失败');
      wx.showToast({ title: '已取消合并', icon: 'success' });
      this.refresh();
    } catch (err) { wx.showToast({ title: String((err && err.message) || err), icon: 'none' }); }
  },

  /* ================= 从 ERP 抓取客户档案（v1.8.53 起；v1.8.57 起只允许手动触发） ================= */
  // 手动新增客户本来就是照着 ERP 客户档案录入的 → 改成直接拉 ERP 客户档案写进 customers：
  //   · 已有同名档案自动绑定；全新客户自动建档（source:'erp'），映射成功即可直接代客开单
  //   · v1.8.57：取消后台自动同步 —— 只能点「从 ERP 同步客户」手动触发（进页面不再自动跑）
  tapSyncErpImport() { this.syncErpImport(false); },

  async syncErpImport(fromAuto) {
    if (this.data.custImporting) return;
    // v1.8.57：只保留手动触发（fromAuto 恒为 false）—— 不再有自动路径，确认弹窗必弹
    if (fromAuto !== true) {
      const ok = await new Promise((resolve) => {
        wx.showModal({
          title: '从 ERP 同步客户',
          content: '将读取管家婆「客户档案」全量名单：\n· 同名且未绑 ERP 的现有档案 → 自动绑定；\n· 全新客户 → 自动新建档案（带 ERP 映射，可直接代客开单）；\n· 已绑其他 ERP 客户的档案 → 不动并列出冲突。\n\n只新增/绑定，不删除、不覆盖已有资料。开始同步？',
          success: (r) => resolve(!!r.confirm),
          fail: () => resolve(false)
        });
      });
      if (!ok) return;
    }
    const that = this;
    this.setData({ custImporting: true, custImportLog: fromAuto === true ? '正在自动同步 ERP 客户…' : '正在从 ERP 读取客户档案…' });
    try {
      const out = await driveJob({
        type: 'custImport',
        payload: {},
        pollId: 'custImport',
        maxSteps: 140,
        stepDelay: 120,
        onProgress(p) { that.setData({ custImportLog: String(p.progress || '正在同步 ERP 客户…') }); }
      });
      if (!out || out.ok === false) {
        throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '同步失败');
      }
      if (out.soft) {
        this.setData({ custImportLog: '同步较慢，后台仍在继续；稍后刷新页面查看结果' });
        return;
      }
      const r = out.result || {};
      const lines = [];
      lines.push('ERP 客户 ' + (r.scanned || r.total || 0) + ' 个：新增档案 ' + (r.added || 0)
        + ' · 绑定已有档案 ' + (r.bound || 0) + ' · 更新 ' + (r.updated || 0)
        + ((r.conflict || 0) ? ' · 冲突跳过 ' + r.conflict : '')
        + ((r.failed || 0) ? ' · 失败 ' + r.failed : ''));
      if (r.addedNames && r.addedNames.length) {
        lines.push('新增客户：' + r.addedNames.slice(0, 10).join('、') + ((r.added || 0) > 10 ? ' …' : ''));
      }
      if (r.clashes && r.clashes.length) lines.push('未覆盖（已有档案绑了其他 ERP 客户）：' + r.clashes.slice(0, 10).join('；'));
      if (r.fails && r.fails.length) lines.push('失败：' + r.fails.slice(0, 5).join('；'));
      lines.push('新增/绑定的客户已带 ERP 映射，可直接「代客开单」。');
      this.setData({ custImportLog: lines.join('\n') });
      this.refresh();
      if (fromAuto === true) {
        if (r.added || r.bound || r.updated) {
          wx.showToast({ title: '已同步 ERP 客户' + (r.added ? ' +' + r.added : ''), icon: 'none' });
        }
      } else {
        wx.showModal({ title: '同步完成', content: lines.join('\n'), showCancel: false });
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      this.setData({ custImportLog: (fromAuto === true ? '自动同步 ERP 客户失败：' : '同步失败：') + msg });
      if (fromAuto !== true) wx.showModal({ title: '同步失败', content: msg, showCancel: false });
    } finally {
      this.setData({ custImporting: false });
    }
  },

  /* ================= ERP 客户映射（一键匹配） ================= */
  async syncErpCust() {
    if (this.data.custImporting) return;
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '一键匹配 ERP 客户',
        content: '将按每个客户的公司名去管家婆模糊查询客户档案：\n· 档案名完全一致 或 只搜到 1 条 → 自动写入映射；\n· 搜到多条（名字对不上）→ 保持未映射，列出候选等你逐条确认。\n\n点一次会一直跑到全部匹配完，无需重复点击。开始匹配？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }
    const that = this;
    this.setData({ custImporting: true, custImportLog: '正在连管家婆查询客户档案…' });
    try {
      // 🚨 同样不能同步直调：批量匹配要查 N 个客户（N 次 ERP 往返），必撞 3 秒上限。
      //    改走 custSync 任务，每个客户一步，进度实时可见。
      // 🚨 一次点完自动跑到底：每批最多 20 个，批与批之间自动衔接，不再弹「再点一次」；
      //    custImporting 全程为 true，杜绝重复点击。
      let done = 0, failed = 0, profiles = 0;
      let fails = [], okNames = [];
      let round = 0;
      let lastTodo = 0, lastBatch = 0, lastTotal = 0;
      while (round < 30) {
        round++;
        const out = await driveJob({
          type: 'custSync',
          payload: { limit: 50 },
          maxSteps: 70,
          stepDelay: 120,
          onProgress(p) { that.setData({ custImportLog: (round > 1 ? '（第 ' + round + ' 批）' : '') + String(p.progress || '') }); }
        });
        if (!out || out.ok === false) {
          throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '匹配失败');
        }
        if (out.soft) { // 单批超时：后台仍在继续，如实告知，不再空转
          that.setData({ custImportLog: '匹配较慢，后台仍在继续；稍后刷新页面查看结果（已匹配 ' + done + ' 个）' });
          break;
        }
        const res = out.result || {};
        done += res.done || 0;
        failed += res.failed || 0;
        profiles += res.profiles || 0;
        if (res.fails) fails = fails.concat(res.fails);
        if (res.okNames) okNames = okNames.concat(res.okNames);
        lastTodo = res.todo || 0; lastBatch = (lastBatch || 0) + (res.batch || 0);
        if (res.total) lastTotal = res.total;
        // 还有没处理完 → 自动进入下一批（不弹「再点一次」，不让管理员重复点）
        if (res.todo > res.batch && (res.done || 0) + (res.failed || 0) >= (res.batch || 0)) {
          continue;
        }
        break;
      }
      const log = [];
      log.push('共比对 ' + lastBatch + ' 个，匹配成功 ' + done + ' 个，需人工确认 ' + failed + ' 个');
      // 比对 0 个时说清是哪一种「没有」，别让管理员以为功能坏了
      if (!lastBatch) {
        log.push(lastTotal
          ? '（客户记录共 ' + lastTotal + ' 条：都已映射，或未填公司名 —— 公司名为空无法比对）'
          : '（客户档案为空，或全部未填公司名）');
      }
      if (profiles) log.push('同步更新客户档案 ' + profiles + ' 条');
      if (fails.length) log.push('需人工确认（保持未映射）：' + fails.slice(0, 10).join('、'));
      if (lastTodo > lastBatch) log.push('（后台已处理 ' + lastBatch + ' 个，剩余 ' + (lastTodo - lastBatch) + ' 个稍后刷新再点一次）');
      this.setData({ custImportLog: log.join('\n') });
      this.refresh();
      wx.showModal({
        title: done ? '匹配完成' : (failed ? '部分匹配完成' : '没有可匹配的映射'),
        content: log.join('\n'),
        showCancel: false
      });
    } catch (e) {
      this.setData({ custImportLog: '匹配失败：' + String((e && e.message) || e) });
      wx.showModal({ title: '匹配失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ custImporting: false });
    }
  },
  // ERP 客户映射的「经手人」回填。
  //
  // 业务背景（老板原话）：经常要帮同事开单，如果经手人填成自己，同事的客户开单就结算在自己名下。
  // 正解是「业绩跟着客户走」——而这要求在**绑定客户**那一刻就把该客户的经手人从 ERP 读回来。
  // 以前绑好的客户库里没有这个值，不补一遍，「跟客户走」对存量客户等于没生效。
  //
  // 🚨 只读 ERP 档案，不写任何单据；只认 btypeid 完全一致的命中，绝不按名字近似改映射。
  async syncHandlers() {
    if (this.data.custImporting) return;
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '同步经手人',
        content: '按每家客户已绑定的 ERP 客户编号，去管家婆读取该客户指定的**经手人**（业绩归属）并记下来。\n\n'
          + '记下之后，给这家客户开单时会自动带上这位经手人 —— 帮同事开单也不会把业绩算到你自己头上。\n\n'
          + '只读取、不改任何单据。开始？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }
    const that = this;
    this.setData({ custImporting: true, custImportLog: '正在连管家婆读取客户经手人…' });
    try {
      let done = 0, noHandler = 0, failed = 0, lastTodo = 0, lastBatch = 0, lastTotal = 0;
      let fails = [], okNames = [];
      let round = 0;
      while (round < 30) {
        round++;
        const out = await driveJob({
          type: 'handlerSync',
          payload: { limit: 50 },
          maxSteps: 70,
          stepDelay: 120,
          onProgress(p) { that.setData({ custImportLog: (round > 1 ? '（第 ' + round + ' 批）' : '') + String(p.progress || '') }); }
        });
        if (!out || out.ok === false) {
          throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '同步失败');
        }
        if (out.soft) {
          that.setData({ custImportLog: '同步较慢，后台仍在继续；稍后刷新页面查看结果（已记下 ' + done + ' 个）' });
          break;
        }
        const res = out.result || {};
        done += res.done || 0;
        noHandler += res.noHandler || 0;
        failed += res.failed || 0;
        if (res.fails) fails = fails.concat(res.fails);
        if (res.okNames) okNames = okNames.concat(res.okNames);
        lastTodo = res.todo || 0; lastBatch = (lastBatch || 0) + (res.batch || 0);
        if (res.total) lastTotal = res.total;
        if (res.todo > res.batch && (res.done || 0) + (res.noHandler || 0) + (res.failed || 0) >= (res.batch || 0)) {
          continue;
        }
        break;
      }
      const log = [];
      log.push('共读取 ' + lastBatch + ' 家：记下经手人 ' + done + ' 家，该客户没设经手人 ' + noHandler + ' 家，查不到 ' + failed + ' 家');
      if (!lastBatch) {
        log.push(lastTotal
          ? '（共 ' + lastTotal + ' 条客户记录：都还没绑 ERP 客户，或都已有经手人）'
          : '（客户档案为空）');
      }
      if (okNames.length) log.push('已记下：' + okNames.slice(0, 10).join('、'));
      if (fails.length) log.push('查不到（建议重新绑定这几家）：' + fails.slice(0, 10).join('、'));
      if (lastTodo > lastBatch) log.push('（后台已处理 ' + lastBatch + ' 家，剩余 ' + (lastTodo - lastBatch) + ' 家稍后刷新再点一次）');
      this.setData({ custImportLog: log.join('\n') });
      this.refresh();
      wx.showModal({ title: done ? '同步完成' : '没有可同步的客户', content: log.join('\n'), showCancel: false });
    } catch (e) {
      this.setData({ custImportLog: '同步失败：' + String((e && e.message) || e) });
      wx.showModal({ title: '同步失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ custImporting: false });
    }
  },

  // 诊断「客户档案列名」（**全程只读**，一次写操作都不发）。
  //
  // 场景：同步经手人读不到，但人在管家婆里亲眼看到「基本信息 → 单位信息」列表
  //   **有「默认经手人」列**（值就是职员：郑印/兰越/张凯林…）⇒ 不是 ERP 没有，
  //   是我们问列的姿势不对（units 问错了，或这一列压根不由 units 决定）。
  //   继续盲猜 unit 编号没有意义：让 ERP 把宽列（units 1..40）与默认列集的
  //   实际返回**整行摊开**，再抓前端 JS 找这一列的真实配置。
  //   一次点击，日志里直接有答案，人复制回来就能按真实列名补上。
  async probeCustQuery() {
    if (this.data.custImporting) return;
    const that = this;
    this.setData({ custImporting: true, custImportLog: '正在诊断客户档案列名（只读，不会改动任何数据）…' });
    let out = null;
    try {
      out = await driveJob({
        type: 'probeCust',
        payload: {},
        // 阶段链：login → unitsA → unitsB → pages → bundle×2 → summary 共 7 步。
        // 单步被 3 秒上限掐断时驱动循环会多耗几步重试，7 步不够走完。
        maxSteps: 14,
        stepDelay: 250,
        pollId: 'probeCust',
        onProgress(p) { that.setData({ custImportLog: '诊断中…' + String(p.progress || '') }); }
      });
    } catch (e) {
      out = { ok: false, errMsg: String((e && e.message) || e || '未知错误'), log: [] };
    }
    this.setData({ custImporting: false });
    const log = (out && out.log) || [];
    if (out && out.ok) {
      this.setData({ custImportLog: log.join('\n') });
      wx.showModal({
        title: '诊断完成',
        content: '已把 ERP 客户档案实际返回的列名和值整行摊开（未改动任何数据）。\n\n'
          + '请点「复制」把完整日志发给开发：按真实列名补进候选表后，再点一次「同步经手人」即可。',
        showCancel: false
      });
      return;
    }
    const msg = (out && out.errMsg) || '诊断失败';
    this.setData({ custImportLog: '诊断失败：' + msg });
    wx.showModal({ title: '诊断失败', content: msg, showCancel: false });
  },

  copyCustLog() {
    const t = this.data.custImportLog || '';
    if (!t) return;
    copySimple(t, '日志已复制');
  },

  /* ================= 授权内联编辑 ================= */
  // 手动新增客户（还没注册 / 未合并）→ 预设价目权限**存在档案上**（customers.perm）。
  // 这样客户还没注册也能先给价；等他注册并合并时，这套权限会自动落到他的账号上。
  startPerm(e) {
    const c = this.data.archiveRows.find(x => x._id === e.currentTarget.dataset.id);
    if (!c) return;
    // v1.6.58：平台管理员身份不在这里发。历史档案若留着 admin 档，先按未授权展示，
    // 保存时也只能落价目档，避免从授权面板再造一个管理员。
    const initialRole = c.permRole === 'admin' ? 'visitor' : (c.permRole || 'visitor');
    const roleIndex = this.data.roles.indexOf(initialRole);
    this.setData({
      editing: { kind: 'archive', id: c._id, company: c.company, name: c.name },
      editRole: initialRole,
      roleIndex: roleIndex < 0 ? 0 : roleIndex,
      editWholesale: !!c.permWholesale,
      editBrands: (c.permBrands || []).slice(),
      editShowStock: !!c.permShowStock,
      editHint: '这是手动客户的**预设价目**：客户还没注册小程序，权限先存在档案上；等他注册后由你合并，这套权限会自动落到他的账号。'
    }, () => this.loadBrands());
  },
  // v1.6.58：管理员分栏现在提供真正的「移除管理员」——把 role 从 admin 降为访客，
  // 回收管理后台入口。此前只有「设为工程商档」且保留 role='admin'，所以管理员删不掉。
  // 仅超管可操作；本人与超管账号不可在这里改。
  async removeAdmin(e) {
    if (!isSuper()) { wx.showToast({ title: '仅超管可移除管理员', icon: 'none' }); return; }
    const openid = e.currentTarget.dataset.openid;
    if (!openid) return;
    const myOpenid = (getApp() && getApp().globalData && getApp().globalData.openid) || '';
    if (myOpenid && openid === myOpenid) { wx.showToast({ title: '不能移除自己', icon: 'none' }); return; }
    const row = (this.data.regFiltered || []).find(function (x) { return x.openid === openid; }) || {};
    if (row.isSuper) { wx.showToast({ title: '超管只能由另一位超管取消', icon: 'none' }); return; }
    const nm = row.displayName || row.company || openid;
    wx.showModal({
      title: '移除管理员',
      content: '「' + nm + '」将失去平台管理员身份，回到普通注册用户（无内部价）。其公司内身份不受影响。确定吗？',
      confirmText: '移除',
      confirmColor: '#DC2626',
      success: async (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: '处理中…' });
        try {
          const res = await adminSetPerm({ openid: openid, role: 'visitor', wholesale: false, dealerBrands: [], showStock: false });
          wx.hideLoading();
          if (res && res.success !== false) {
            wx.showToast({ title: '已移除管理员', icon: 'success' });
            this.refresh();
          } else {
            wx.showModal({ title: '移除失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
          }
        } catch (e2) {
          wx.hideLoading();
          wx.showModal({ title: '移除失败', content: (e2 && e2.message) || '网络异常', showCancel: false });
        }
      }
    });
  },

  // v1.6.11：超管开关（只有超管看得见 / 调得动；不能对自己操作）。用于把某平台管理员设为超管（平台所有者）
  async toggleSuper(e) {
    const openid = e.currentTarget.dataset.openid;
    const on = String(e.currentTarget.dataset.on) === '1';
    const row = (this.data.regFiltered || []).find(function (x) { return x.openid === openid; }) || {};
    const nm = row.displayName || row.company || openid;
    // v1.6.12 补：不能改自己的超管身份（前端先拦，云端 adminSetPerm 同样会拒；避免误点把自己锁在外面）
    const myOpenid = (getApp() && getApp().globalData && getApp().globalData.openid) || '';
    if (myOpenid && openid === myOpenid) {
      wx.showToast({ title: '不能修改自己的超管身份', icon: 'none' });
      return;
    }
    wx.showModal({
      title: on ? '设为超级管理员' : '取消超级管理员',
      content: on
        ? '「' + nm + '」将成为超级管理员：不受公司管理、保留全品牌底价直通、可管平台模型与全局知识库。确定吗？'
        : '取消后「' + nm + '」不再享有超管权限（全品牌底价直通 / 平台模型 / 全局知识库），回到普通平台管理员档（受公司管理）。确定吗？',
      confirmText: on ? '设为超管' : '取消超管',
      success: async (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: '处理中…' });
        try {
          const res = await adminSetPerm({ openid: openid, isSuper: on });
          wx.hideLoading();
          if (res && res.success !== false) {
            wx.showToast({ title: on ? '已设为超管' : '已取消超管', icon: 'success' });
            this.refresh();
          } else {
            wx.showModal({ title: '操作失败', content: (res && res.errMsg) || '请稍后重试', showCancel: false });
          }
        } catch (e2) {
          wx.hideLoading();
          wx.showModal({ title: '操作失败', content: (e2 && e2.message) || '网络异常', showCancel: false });
        }
      }
    });
  },

  // 注册登录客户 → 编辑其权限（按 openid 授权，注册用户无需建档）
  startRegPerm(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    // v1.6.58：管理员档不从这里改价目档了；在「管理员」分栏用「移除管理员」处理。
    if (op.role === 'admin' || op.isAdminRow) {
      wx.showToast({ title: '平台管理员请在管理员分栏处理', icon: 'none' });
      return;
    }
    const initialRole = op.role || 'visitor';
    const roleIndex = this.data.roles.indexOf(initialRole);
    this.setData({
      editing: { kind: 'user', openid: op.openid, company: op.company, name: op.name },
      editRole: initialRole,
      roleIndex: roleIndex < 0 ? 0 : roleIndex,
      editWholesale: !!op.wholesale,
      editBrands: (op.dealerBrands || []).slice(),
      editShowStock: !!op.showStock,
      editHint: op.merged ? '该注册客户已合并过手动档案，权限由你在这里直接调整。' : ''
    }, () => this.loadBrands());
  },

  cancelEdit() { this.setData({ editing: null }); },

  async loadBrands() {
    // 🚨 品牌选项与「品牌管理」同源，**代码里没有品牌名单**：
    //    云端 brandMeta（含尚未录入商品的品牌）∪ 商品实际用到的品牌，并排除已隐藏的品牌，
    //    最后保留当前已选（被隐藏的品牌也要留着，否则编辑态会丢勾选）。
    //    v1.5.35 之前这里还并了一份 BRANDS 常量，导致删掉的品牌又出现在放通列表里。
    let cloudNames = [];
    let cloudHidden = [];
    try {
      const res = await callFunction('brandMeta', { action: 'get' });
      cloudNames = (res && res.items ? res.items : []).map((m) => m.name).filter(Boolean);
      cloudHidden = (res && res.deleted ? res.deleted : []).filter(Boolean);
    } catch (e) { /* 云品牌读不到就退化为商品实际品牌，不阻断页面 */ }

    let dyn = [];
    try {
      const list = (await getAllProducts()) || [];
      const seen = {};
      list.forEach((p) => {
        const b = (p && p.brand) || '';
        if (b && !seen[b]) { seen[b] = true; dyn.push(b); }
      });
    } catch (e) { /* 取不到就退化为空列表，不阻断页面 */ }

    const all = [];
    // 1) 云端品牌配置优先（与品牌管理页同源）
    cloudNames.forEach((b) => { if (b && all.indexOf(b) < 0 && cloudHidden.indexOf(b) < 0) all.push(b); });
    // 2) 商品实际用到的品牌（库里有但云端没列的）
    dyn.forEach((b) => { if (b && all.indexOf(b) < 0 && cloudHidden.indexOf(b) < 0) all.push(b); });
    // 3) 当前已选品牌（即便被隐藏也要保留，否则编辑态会丢勾选）
    (this.data.editBrands || []).forEach((b) => { if (b && all.indexOf(b) < 0) all.push(b); });

    this.setData({ brands: all }, () => { this.syncBrandOptions(); this.syncCertBrandOptions(); });
  },

  applyBrandSelection(sel) {
    const list = sel || [];
    const options = (this.data.brands || []).map((name) => ({
      name: name,
      on: list.indexOf(name) >= 0
    }));
    this.setData({
      brandOptions: options,
      editBrands: list,
      editBrandsText: list.join('、')
    });
  },

  syncBrandOptions() {
    this.applyBrandSelection(this.data.editBrands || []);
  },

  onRoleChange(e) {
    const idx = Number(e.detail.value);
    this.setData({ editRole: this.data.roles[idx], roleIndex: idx });
  },
  onWholesale(e) {
    this.setData({ editWholesale: e.detail.value });
  },
  // 需求③：查看库存开关
  onShowStock(e) {
    this.setData({ editShowStock: e.detail.value });
  },
  onBrandToggle(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const opts = (this.data.brandOptions || []).slice();
    if (!opts[idx]) return;
    opts[idx] = { name: opts[idx].name, on: !opts[idx].on };
    this.applyBrandSelection(opts.filter((o) => o.on).map((o) => o.name));
  },
  selectAllBrands() {
    this.applyBrandSelection((this.data.brands || []).slice());
  },
  clearBrands() {
    this.applyBrandSelection([]);
  },

  // ── 工程商认证审核（通过 / 驳回）──────────────────────────────────────
  // 通过 = 一个面板里定完三件事：身份（含经销品牌）、能否看库存、是否顺便合并到已有客户档案。
  // 以前要「通过 → 授权 → 合并」三次，每次都得重新把这个人找出来，还不能确定合并的是同一个人。
  //
  // 🚨 提交顺序**必须**是「先合并、再写身份」：
  //    linkUser 会按档案预设/默认口径兜底授权一次（ensureAuthorizedOnMerge），
  //    先写身份再合并的话，刚设好的经销商会被这次兜底刷回工程商。
  openCertSheet(e) {
    const openid = e.currentTarget.dataset.openid;
    const row = this.data.regRows.find(x => x.openid === openid);
    if (!row) return;
    // 默认身份取「不低于现有档位」：点一次通过不该把人从经销商降成工程商
    const cur = (row.role === 'dealer' || row.role === 'wholesaler') ? row.role : 'wholesaler';
    const idx = this.data.certRoles.indexOf(cur);
    const kw = String(row.certCompany || '').trim();
    const list = this.buildCertArchList(kw, '');
    // 同名档案只做「提示」，绝不自动选中：合并错人会把别人的历史单据挂到他名下
    const same = list.filter(function (a) { return a.sameCompany; });
    this.setData({
      certSheet: true,
      certOpenid: openid,
      certRow: row,
      certRole: cur,
      certRoleIndex: idx < 0 ? 1 : idx,
      certShowStock: row.showStock !== false,
      certBrands: cur === 'dealer' ? (row.dealerBrands || []).slice() : [],
      certBrandsText: cur === 'dealer' ? (row.dealerBrands || []).join('、') : '',
      certMergeMode: 'none',
      certMergeId: '',
      certMergeKeyword: kw,
      certArchList: list,
      certArchHint: same.length
        ? ('档案里有 ' + same.length + ' 条与申请公司同名的客户，建议直接合并（少一个重复客户）。')
        : ''
    }, () => this.loadBrands());
  },

  closeCertSheet() {
    if (this.data.certSaving) return;
    this.setData({ certSheet: false });
  },

  // 合并候选：手动新增客户里**还没被合并**的档案（已合并的已在注册客户那边，不该再挂第二个人）
  buildCertArchList(keyword, selectedId) {
    const kw = String(keyword || '').trim().toLowerCase();
    const rows = this.data.archiveRows || [];
    const list = [];
    rows.forEach(function (a) {
      const text = (a.alias || a.company || '') + ' ' + (a.name || '') + ' ' + (a.phone || '');
      if (kw && text.toLowerCase().indexOf(kw) < 0) return;
      list.push({
        _id: a._id,
        label: (a.alias || a.company || '（未填公司）') + (a.name ? ' · ' + a.name : ''),
        sub: a.erpBound ? 'ERP已映射' : 'ERP未映射',
        linked: !!a.linkedOpenid && !a.linkedMissing,   // 已关联别的账号（合并会抢过来，要提示）
        dead: !!a.linkedMissing,                        // 关联的账号已注销，可直接接回
        sameCompany: !!kw && String(a.company || '').trim().toLowerCase() === kw,
        on: a._id === selectedId
      });
    });
    // 同名档案排最前（管理员开面板就是为了找它）
    list.sort(function (x, y) {
      if (x.sameCompany !== y.sameCompany) return x.sameCompany ? -1 : 1;
      return 0;
    });
    return list;
  },

  onCertRoleChange(e) {
    const idx = Number(e.detail.value);
    const role = this.data.certRoles[idx] || 'wholesaler';
    const patch = { certRole: role, certRoleIndex: idx };
    // 切到经销商时把上一次选的品牌留着（同一人重开面板的情况），切走则清空品牌
    if (role !== 'dealer') { patch.certBrands = []; patch.certBrandsText = ''; }
    this.setData(patch, () => this.applyCertBrands(this.data.certBrands || []));
  },

  onCertShowStock(e) { this.setData({ certShowStock: e.detail.value }); },

  applyCertBrands(list) {
    const sel = list || [];
    const all = this.data.brands || [];
    this.setData({
      certBrands: sel,
      certBrandsText: sel.join('、'),
      certBrandOptions: all.map(function (n) { return { name: n, on: sel.indexOf(n) >= 0 }; })
    });
  },
  syncCertBrandOptions() { this.applyCertBrands(this.data.certBrands || []); },
  onCertBrandToggle(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const opts = (this.data.certBrandOptions || []).slice();
    if (!opts[idx]) return;
    opts[idx] = { name: opts[idx].name, on: !opts[idx].on };
    this.applyCertBrands(opts.filter(function (o) { return o.on; }).map(function (o) { return o.name; }));
  },
  certSelectAllBrands() { this.applyCertBrands((this.data.brands || []).slice()); },
  certClearBrands() { this.applyCertBrands([]); },

  onCertMergeMode(e) {
    const mode = e.currentTarget.dataset.m === 'archive' ? 'archive' : 'none';
    this.setData({ certMergeMode: mode, certMergeId: mode === 'none' ? '' : this.data.certMergeId });
  },
  onCertMergeKeyword(e) {
    const kw = e.detail.value || '';
    this.setData({ certMergeKeyword: kw, certArchList: this.buildCertArchList(kw, this.data.certMergeId) });
  },
  pickCertArchive(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    this.setData({ certMergeId: id, certArchList: this.buildCertArchList(this.data.certMergeKeyword, id) });
  },
  // 没有匹配档案 → 用申请资料新建一份并合并（复用建档表单，保存后自动 linkUser）
  certCreateArchive() {
    const openid = this.data.certOpenid;
    this.setData({ certSheet: false });
    wx.showToast({ title: '已带入申请资料，保存后自动合并', icon: 'none', duration: 2600 });
    this.openOrphan({ currentTarget: { dataset: { openid: openid } } });
  },

  async confirmCertApprove() {
    const d = this.data;
    const openid = d.certOpenid;
    if (!openid || d.certSaving) return;
    if (d.certRole === 'dealer' && (!d.certBrands || !d.certBrands.length)) {
      wx.showModal({
        title: '未选择品牌',
        content: '经销商必须至少放通一个品牌，否则和「工程商」没有区别。请选品牌，或把身份改成「工程商」。',
        showCancel: false
      });
      return;
    }
    const needMerge = !(d.certRow && d.certRow.merged) && d.certMergeMode === 'archive';
    if (needMerge && !d.certMergeId) {
      wx.showModal({
        title: '还没选档案',
        content: '请在上面选中要合并的客户档案；不想合并就把「合并到客户档案」改成「不合并」。',
        showCancel: false
      });
      return;
    }

    this.setData({ certSaving: true });
    let mergedNow = false;
    try {
      // ① 先合并：档案上的信息/ERP 映射/预设权限会一起落到这个账号上
      if (needMerge) {
        const lr = await callFunction('customers', { action: 'linkUser', id: d.certMergeId, openid: openid });
        if (!lr || lr.success === false) throw new Error((lr && lr.errMsg) || '合并失败');
        mergedNow = true;
      }
      // ② 再定身份：这一步最后写，确保面板里选的档位是最终值
      const res = await reviewCert({
        openid: openid,
        decision: 'approve',
        role: d.certRole,
        dealerBrands: d.certBrands,
        showStock: d.certShowStock
      });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '审核失败');
      this.setData({ certSaving: false, certSheet: false });
      wx.showToast({ title: mergedNow ? '已通过并合并' : '已通过', icon: 'success' });
      this.refresh();
      if (res.warn) {
        wx.showModal({ title: '已通过 · 有一点要注意', content: res.warn, showCancel: false });
      }
    } catch (err) {
      this.setData({ certSaving: false });
      const msg = String((err && err.message) || err);
      wx.showModal({
        title: mergedNow ? '已合并，身份没写进去' : '审核失败',
        content: mergedNow
          ? ('客户档案已合并完成。\n但身份/认证写入失败：' + msg + '\n\n请再点一次「通过」，合并这一步会自动跳过，只补写身份。')
          : msg,
        showCancel: false
      });
      if (mergedNow) this.refresh();
    }
  },

  async rejectCert(e) {
    const openid = e.currentTarget.dataset.openid;
    if (!openid) return;
    const row = this.data.regRows.find(x => x.openid === openid);
    wx.showModal({
      title: '驳回认证',
      content: '驳回【' + ((row && (row.certCompany || row.certName)) || '该用户') +
        '】的认证申请？驳回后该用户仍为访客，可重新提交。',
      showCancel: true,
      confirmText: '驳回',
      success: async (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: '审核中' });
        try {
          const res = await reviewCert({ openid: openid, decision: 'reject' });
          if (!res || res.success === false) throw new Error((res && res.errMsg) || '审核失败');
          wx.hideLoading();
          wx.showToast({ title: '已驳回', icon: 'none' });
          this.refresh();
        } catch (err) {
          wx.hideLoading();
          wx.showModal({ title: '审核失败', content: String((err && err.message) || err), showCancel: false });
        }
      }
    });
  },

  async saveEdit() {
    if (!this.data.editing) return;
    const { editing, editRole, editWholesale, editBrands, editShowStock } = this.data;

    // v1.6.58：身份与价目档彻底分开 —— 本面板只能发工程商 / 经销商 / 访客。
    if (editRole === 'admin') {
      wx.showToast({ title: '请到公司管理里设置平台管理员', icon: 'none' });
      return;
    }

    if (editRole === 'dealer' && (!editBrands || editBrands.length === 0)) {
      wx.showModal({
        title: '未选择品牌',
        content: '经销商必须至少放通一个品牌；不选品牌的话，保存后仍然看不到经销商价。',
        showCancel: false
      });
      return;
    }

    wx.showLoading({ title: '保存中' });
    try {
      let res;
      if (editing.kind === 'companyGroup') {
        // 公司级授权（v1.5.111）：同一套身份应用到该公司全部员工，逐个下发
        const g = this.data.companyGroups[editing.gi] || { members: [] };
        const targets = (g.members || []).filter((m) => m.openid && !m.isAdminRow);
        let okN = 0, failN = 0;
        for (const m of targets) {
          try {
            const r = await adminSetPerm({
              openid: m.openid,
              role: editRole,
              wholesale: editWholesale,
              dealerBrands: editBrands,
              showStock: !!editShowStock
            });
            if (r && r.success !== false) okN++; else failN++;
          } catch (e2) { failN++; }
        }
        if (!targets.length) throw new Error('该公司没有可授权的注册员工');
        if (failN) throw new Error('应用完成：成功 ' + okN + ' 人、失败 ' + failN + ' 人，可重试');
        res = { success: true, applied: okN };
      } else if (editing.kind === 'archive') {
        // 手动客户：权限存在档案上（客户还没注册，users 里没有他）
        const arch = this.data.archiveRows.find(x => x._id === editing.id) || {};
        res = await callFunction('customers', {
          action: 'save',
          id: editing.id,
          company: arch.company || '', name: arch.name || '',
          permRole: editRole,
          permWholesale: editWholesale,
          permDealerBrands: editBrands,
          showStock: !!editShowStock
        });
      } else {
        res = await adminSetPerm({
          openid: editing.openid,
          role: editRole,
          wholesale: editWholesale,
          dealerBrands: editBrands,
          showStock: !!editShowStock
        });
      }
      if (!res || res.success === false) {
        throw new Error((res && res.errMsg) || '保存失败');
      }
      wx.hideLoading();
      wx.showToast({ title: res && res.applied ? '已应用到 ' + res.applied + ' 名员工' : '已保存', icon: 'success' });
      this.setData({ editing: null });
      this.refresh();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({
        title: '保存失败',
        content: String((e && e.message) || e || '未知错误'),
        showCancel: false
      });
    }
  }
}));
