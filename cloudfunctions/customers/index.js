// cloudfunctions/customers/index.js
// 客户档案（管理员维护的 CRM 数据，与用户端 users 集合完全隔离）。
// 用途：管理员代客开单时选客户、带出地址与 ERP 客户对应关系；
//      客户注册小程序后，管理员可把档案与注册用户关联（linkedOpenid），
//      关联后代客开单按该用户的价目授权取价，ERP 走档案绑定的 btypeid。
// 结构：{ company, name, alias, phone, address, note, erpBtypeid, erpName, erpCode,
//         erpEtypeid, erpEtypeName,   // 经手人（业绩归属）：编号=开单报文用，姓名=显示用
//         linkedOpenid, linkedAt, createdAt, updatedAt }
// alias = 备注名（管理员自己认人的叫法）：订单列表里**优先显示**它，没填才用「公司·姓名」。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function clean(s, n) { return String(s == null ? '' : s).trim().slice(0, n || 120); }

// ===== 经手人（业绩归属）保存前校验 =====
// 2026-10-15 用户实测：手填错编号也能保存，直到开单 ERP 才报「对不上职员」。
// 数据源 = erpApi 写下的职员表快照 erpEtypes（跨云函数读集合，毫秒级，不出网）。
// 快照由 erpApi 在 etypeList / etypeRefresh / 开单校验时自动维护 ——
// 前端选人弹层一打开就会触发刷新，所以正常使用时快照总是热的。
let _etypeSnap = null; // 实例级缓存，容器复用期间不重复读
async function etypeWarm() {
  if (_etypeSnap) return;
  try {
    const d = (await db.collection('erpEtypes').doc('all').get().catch(() => null));
    const list = (d && d.data && d.data.list) || [];
    // 🚨 空列表**不缓存**：erpApi 首次刷新前快照是空的，缓存了空数组 = 实例一生校验失效。
    //    空时每次重读（毫秒级 doc get），erpApi 一写入快照立即生效（harness K8→K1 顺序实测抓到）。
    if (list.length) _etypeSnap = list;
  } catch (e) { /* 读不到当空 */ }
}
async function etypeCheckLocal(etypeid) {
  const id = String(etypeid == null ? '' : etypeid).trim();
  if (!id) return { ok: true };                     // 不设经手人是合法状态
  if (id === '0') return { ok: false, msg: '经手人编号 0 无效（0 = 未设置，请从职员列表选择）' };
  await etypeWarm();
  return etypeCheckSync(id);
}
// 同步版：快照已就绪时用（batchSave 的非 async 行回调）
function etypeCheckSync(etypeid) {
  const id = String(etypeid == null ? '' : etypeid).trim();
  if (!id) return { ok: true };
  if (id === '0') return { ok: false, msg: '经手人编号 0 无效（0 = 未设置，请从职员列表选择）' };
  if (!_etypeSnap || !_etypeSnap.length) return { ok: true, unverified: true }; // 快照没数据：放行，由开单侧严拦
  const hit = _etypeSnap.find(function (e) { return e.etypeid === id; });
  if (!hit) return { ok: false, msg: '经手人编号「' + id + '」在管家婆职员表里不存在，请从职员列表重新选择' };
  if (hit.stop) return { ok: false, msg: '职员 ' + (hit.etypeName || id) + ' 已在管家婆停用，请换一位在职职员' };
  return { ok: true, name: hit.etypeName };
}

// 公司管理员（v1.5.99）：本人是某公司创建者，或被创建者列入该公司 admins 名单。
// 只放通管理后台（订单/商品/客户/ERP 对接），不改定价档位；dbClean 等系统级功能不放通。
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}
/* ══════════ 超管（v1.6.11）══════════
   口径调整：users.role==='admin' 只是「平台管理后台」身份，不再等于豁免公司管理的超级身份。
   公司员工被标成平台管理员档后，与普通员工一样受本公司管理（价目档 / 公司管理员身份 / 不可被改的
   只是「超管专属权限」：平台模型、全局知识库、重置管理员档位等）。
   谁是「超管」：users.isSuper === true，或 openid 在 config.platformSuper.openids 名单里。
   两条都是加法——不改历史数据也能立刻把某个 admin 账号升为超管（控制台改一条 config 即可）。 */
async function isSuperOpenid(openid) {
  if (!openid) return false;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data;
    const doc = Array.isArray(d) ? d[0] : d;
    const list = (doc && Array.isArray(doc.openids)) ? doc.openids : [];
    if (list.indexOf(openid) >= 0) return true;
  } catch (e) { /* config 不存在 = 没配超管名单 */ }
  try {
    const docs = await findUserDocs(openid);
    if (docs.some(function (u) { return u && u.isSuper === true; })) return true;
  } catch (e) { /* 继续兜底 */ }
  // v1.6.11 补（v1.6.19 修正）：系统里一个超管都没登记时的兜底 —— 只有当整个系统**只有一个 admin**
  //（= 唯一管理员，没有别的管理员可管它）才把他当超管；有多个 admin 时不再把所有 admin 当超管
  //（此前会把公司里「平台管理员档」员工全显示成超管，权限按钮也被隐藏）。
  try {
    const r2 = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
    if (r2 && (r2.data || []).length > 0) return false;
    const allAdmins = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
    const ids = (allAdmins.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
    if (ids.length === 1) return ids[0] === openid; // 唯一 admin → 就是超管
    return false;
  } catch (e2) { return false; }
}

// v1.6.60：平台管理员是个人身份（users.role==='admin'），不存在「公司持有平台管理员权限、员工共享」。
// 管理后台入口 = 个人平台管理员（含超管）或公司管理员（仅本公司管理）；旧 isInPlatformAdminCompany 已删除。
async function isAdminOpenid(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  if (!openid) return false;
  // ① 白名单：doc().get() 返回**对象**，老代码写 res.data[0] 恒 undefined —— 白名单从来没生效过。
  //    这里的 openids 是「掉档自救」的兜底：role 被任何路径写乱，白名单仍把他认成管理员。
  // ② users：_openid ∪ openid **双主键并集**。老档案只有业务字段 openid，
  //    只查 _openid 会把老管理员判成访客（本项目反复踩过的坑）。
  try {
    const docs = await findUserDocs(openid);
    return docs.some(function (u) { return u && u.role === 'admin'; });
  } catch (e) { return false; }

}

// v1.6.60：超管本人公司的成员集合（内部员工）。平台管理员只能从超管公司的成员里授予，
// 取消后他们回到普通员工 —— 历史遗留的 pending 工程商认证申请属于「客户认证」，不该冒出来
// 变成客户管理里的「待认证」。读侧直接不展示这些内部账号的 certApply（写侧 adminSetPerm 也会结掉）。
async function internalStaffSet() {
  // v1.6.60：曾为平台管理员的人（everPlatformAdmin）一并视为内部账号 —— 取消管理员后，
  // 他们历史上提交过的工程商认证申请（pending）不能变成客户管理里的「待认证」。
  const supers = { _ever: 1 };
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    (doc && Array.isArray(doc.openids) ? doc.openids : []).forEach(function (o) { if (o) supers[o] = 1; });
  } catch (e) {}
  try {
    const su = await db.collection('users').where({ isSuper: true }).field({ _openid: true, openid: true }).limit(50).get();
    (su.data || []).forEach(function (u) { if (u && (u._openid || u.openid)) supers[u._openid || u.openid] = 1; });
  } catch (e) {}
  const set = {};
  try {
    // v1.6.60：曾为平台管理员者（everPlatformAdmin）与超管本人，一并纳入内部账号集合 ——
    // 取消管理员后，他们历史上提交过的工程商认证申请（pending）不能变成客户管理里的「待认证」。
    const ever = await db.collection('users').where({ everPlatformAdmin: true }).field({ _openid: true, openid: true }).limit(200).get();
    // everPlatformAdmin 的人会把集合标出来；若他又是超管本人，也要保留在超管集合里
    (ever.data || []).forEach(function (u) { const o = u && (u._openid || u.openid); if (o) set[o] = 1; });
  } catch (e) {}
  try {
    const co = await db.collection('customers').where({ createdBy: 'user' })
      .field({ ownerOpenid: true, linkedOpenid: true, admins: true, members: true }).limit(100).get();
    (co.data || []).forEach(function (c) {
      if (!c || !supers[c.ownerOpenid]) return;
      [c.ownerOpenid, c.linkedOpenid].concat(Array.isArray(c.admins) ? c.admins : [], Array.isArray(c.members) ? c.members : [])
        .forEach(function (o) { if (o) set[o] = 1; });
    });
  } catch (e) {}
  return set;
}

// 集合就绪检查只做一次：容器复用期间后续请求不再付这次网络往返。
// 原来每次进「客户管理」都要先 createCollection 再查，白白多一个 RTT。
const _ready = {};
async function ensureCollection(name) {
  if (_ready[name]) return;
  try { await db.createCollection(name); } catch (e) { /* 已存在 */ }
  _ready[name] = true;
}

/* ---------------- 客户档案 ↔ ERP 映射：状态打通 ---------------- */
// 「客户管理」绑 ERP 与「ERP 对接」配客户映射，是同一件事的两个入口。
// 两边共用同一套判定，写一边立刻同步另一边：
//   · 这里绑了 ERP → ERP 对接里该用户显示「已映射」
//   · 那边配了映射 → 这里显示「已绑定 ERP」
// 打通键：linkedOpenid（强）。没有关联用户时按 company 一致兜底（弱）。
function normCustKey(s) {
  return String(s == null ? '' : s).trim().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/（/g, '(').replace(/）/g, ')');
}

// 「已绑定 ERP」的唯一口径（与 erpSync / erpApi 完全一致，不要各写一套）
function erpBoundOf(c) {
  // 客户档案用 erpBtypeid/erpCode/erpName；ERP 对接映射(erpCustomers)用 btypeid/erpCode/erpName。
  // 两边都认，否则「只存了 btypeid」的映射会被判成未绑定，分栏与开单守卫就失真了。
  return !!(c && (c.erpBtypeid || c.btypeid || c.erpCode || c.erpName));
}

// 自建客户关联登录用户后，把建档信息写入登录用户的 remarks（登录客户备注）。
// 建档信息本身是可信源，每次重算幂等，不会累积重复；关联即同步，
// 建档编辑（save，且已关联）也同步，保证备注始终反映最新档案。
async function applyArchiveRemarks(c) {
  const openid = (c && c.linkedOpenid) || '';
  if (!openid) return 0;
  const lines = [];
  lines.push('建档客户：' + (c.company || '') + (c.name ? ' · ' + c.name : ''));
  if (c.phone) lines.push('手机：' + c.phone);
  if (c.address) lines.push('地址：' + c.address);
  if (c.erpName || c.erpBtypeid || c.erpCode) {
    lines.push('ERP：' + [c.erpName, c.erpCode, c.erpBtypeid].filter(Boolean).join(' / '));
  }
  if (c.note) lines.push('备注：' + c.note);
  const remarks = lines.join('\n');
  try {
    await db.collection('users').where({ _openid: openid }).update({
      data: { remarks: remarks, archiveLinkedAt: db.serverDate() }
    });
    return 1;
  } catch (e) { return 0; }
}

// 「已授权」的唯一口径（与前端 isAuthorized / utils/auth 同口径，别各写一套）
function isAuthorizedUser(u) {
  if (!u) return false;
  const pa = u.pricesAuthorized || {};
  return u.role === 'wholesaler' || u.role === 'dealer' || u.role === 'admin' ||
    !!pa.wholesale || ((pa.dealerBrands || []).length > 0);
}

// 合并（档案 → 注册用户）时确保目标用户**已被授权**。
//
// 需求原话：「已合并用户一定是已授权过的」。管理员手动建档再合并，目的就是让这个客户
// 看得到内部价目；合并完还是访客价，等于白合并、还得再点一次授权。
// 档案上预设了价目权限（perm）就用档案的；没预设则至少给「工程商 · 成本价」。
async function ensureAuthorizedOnMerge(openid, archive) {
  try {
    const r = await db.collection('users').where({ _openid: openid }).get();
    const u = (r.data || [])[0];
    if (!u) return { applied: false, errMsg: '用户不存在' };
    if (isAuthorizedUser(u)) return { applied: false, role: u.role || 'visitor' };
    const pr = (archive && archive.perm) || {};
    const role = pr.role || 'wholesaler';
    const patch = {
      role: role,
      pricesAuthorized: {
        wholesale: pr.wholesale !== false,
        dealer: role === 'dealer',
        dealerBrands: role === 'dealer' ? (pr.dealerBrands || []) : [],
        // 需求③：档案预设的「查看库存」随合并落到用户身上
        showStock: !!pr.showStock
      },
      updatedAt: db.serverDate()
    };
    // 🚨 必须按文档 _id 更新：CloudBase 的 _openid 是系统字段，它的查询路径与写入路径不一致，
    //    存在「where({_openid}).update() 静默 0 行」的偶发情况（系统 _openid 与业务 openid 字段错位时尤甚）。
    //    用刚查到的 u._id 去 doc(_id) 更新，命中是确定性的。
    const st = await db.collection('users').doc(u._id).update({ data: patch });
    return { applied: !!(st.stats && st.stats.updated), role: role };
  } catch (e) {
    return { applied: false, errMsg: String((e && e.message) || e) };
  }
}

async function loadErpMaps() {
  const out = {};
  try {
    let maps = [];
    const LIMIT = 100;
    for (let skip = 0; skip <= 20000; skip += LIMIT) {
      const r = await db.collection('erpCustomers').orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
      maps = maps.concat(r.data || []);
      if ((r.data || []).length < LIMIT) break;
    }
    maps.forEach((m) => { if (m._openid) out[m._openid] = m; });
  } catch (e) { /* erpCustomers 不存在时按「全都没映射」处理 */ }
  return out;
}

// ===== 公司（多成员）模型支撑 =====
// 「员工自己的公司档案」（v1.5.120）：用户在「我的公司」自己创建/加入的公司，createCompany 写入
// createdBy:'user' 与 admins；管理员在客户管理「手动新增客户」建的档案没有这两个标记。
// 取消合并只解除「手动新客户档案的合并关系 + 对应 ERP 映射」，绝不能动员工自己的公司档案。
function isOwnCompanyArchive(c) {
  return !!(c && (c.createdBy === 'user' || (Array.isArray(c.admins) && c.admins.length > 0)));
}
// 一个 ERP 客户（customers 档案）可由多位微信用户共用：ownerOpenid=主账号，members=成员 openid 数组（含主账号）。
// linkedOpenid 保留为「主账号」，兼容旧链路（getOrders / getOrder / pushOrder 仍按它认领主账号的单）。
// 用户端「公司管理」动作不需要管理员，各自内部按「本人是否主账号/成员」鉴权。
function memberOpenidsOf(c) {
  if (!c) return [];
  const ms = Array.isArray(c.members) ? c.members.filter(Boolean) : [];
  if (ms.length) return ms;
  if (c.linkedOpenid) return [c.linkedOpenid];
  return [];
}

// v1.6.60：ERP 映射归属公司创始人身份（createdBy:'user' 自建档案的 ownerOpenid）。
// 取消合并（unbindUser）只应从 erpCustomers 里删「没有创始人公司承接」的临时映射：
//   · 手动档案带进来的映射（该 openid 并非任何 createdBy:'user' 档案的 owner/member/主账号）→ 必删；
//   · 员工/管理员自己就是创始人公司档案的 owner → 保留（由该档案重新 sync 出映射）；
//   · 普通成员 / 公司管理员被从手动档案取消合并 → 手动档案的映射也要收紧：只按创始人档案重新 sync。
function hasFounderCompanyDoc(c) {
  return !!(c && c.createdBy === 'user');
}
function isFounderArchiveFor(arc, openid) {
  // 只有 self 建的公司档案（createdBy:'user'）的 ownerOpenid 才是「创始人」；
  // 手动建档（createdBy 缺省）即便 ownerOpenid 被写成某人，也不具备带给全员的资格。
  return !!(openid && arc && arc.createdBy === 'user' && arc.ownerOpenid === openid);
}
// 公司管理员 = 创建者 ∪ admins 名单（v1.5.107）。邀请/审批/移除/权限这类成员管理
// 操作统一按这个口径 —— 文案早就叫「仅公司管理员可…」，判定原来却只认创建者，
// 被提名的公司管理员实际上一什么都做不了。
function isCompanyManager(c, openid) {
  if (!c || !openid) return false;
  if (c.ownerOpenid === openid) return true;
  return Array.isArray(c.admins) && c.admins.indexOf(openid) >= 0;
}
// 找到本人所属公司（主账号或成员均可）。
async function findMyCompany(openid, col) {
  // 优先按「创建者 / 主账号」命中（v1.5.107）：若一人同时挂在多份公司档案里
  // （历史脏数据），创建者档案才是他真正的公司；普通成员命中只作兜底。
  const r1 = await col.where(_.or([{ ownerOpenid: openid }, { linkedOpenid: openid }])).limit(1).get();
  if ((r1.data || [])[0]) return r1.data[0];
  const r2 = await col.where({ members: openid }).limit(1).get();
  return (r2.data || [])[0] || null;
}
// 某人是否已属其他公司（「一人仅一家」约束）。
async function alreadyInOtherCompany(openid, col, exceptCompanyId) {
  const q = _.or([{ ownerOpenid: openid }, { linkedOpenid: openid }, { members: openid }]);
  const r = (await col.where(q).limit(1).get());
  const hit = (r.data || [])[0];
  if (!hit) return false;
  if (exceptCompanyId && hit._id === exceptCompanyId) return false;
  return true;
}
// 公司档案「主账号」openid（v1.5.155）：主账号 = 创始人。
//   · 员工自己「我的公司」档案（createdBy:'user'）→ ownerOpenid（创建者）
//   · 管理员手动建档的公司档案 → linkedOpenid（无则 ownerOpenid）
function primaryOpenidOf(c) {
  if (!c) return '';
  if (isOwnCompanyArchive(c)) return c.ownerOpenid || c.linkedOpenid || '';
  return c.linkedOpenid || c.ownerOpenid || '';
}
// 本人当前关联的公司档案（排除本次要加入的公司），拆两类（v1.5.155）：
//   owned   ：本人「自行注册」的公司（我的公司档案 createdBy:'user' 且本人是主账号）
//             → 加入别家公司时自动解散，本人以员工身份加入
//   blocking：其余关联（手动建档公司的账号 / 别人创建公司的成员）→ 仍按一人一家拦截
async function joinConflictOf(openid, col, exceptCompanyId) {
  const out = { owned: [], blocking: [] };
  if (!openid) return out;
  const q = _.or([{ ownerOpenid: openid }, { linkedOpenid: openid }, { members: openid }]);
  const r = await col.where(q).limit(50).get();
  (r.data || []).forEach(function (c) {
    if (!c || (exceptCompanyId && c._id === exceptCompanyId)) return;
    if (c.createdBy === 'user' && c.ownerOpenid === openid) out.owned.push(c);
    else out.blocking.push(c);
  });
  return out;
}
// 自动解散本人当前所在的公司（v1.6.147 扩写）——
//   原来（v1.5.155）只删 createdBy:'user' && ownerOpenid===openid 的「自建公司」；
//   用户要求：接受别家公司邀请后，原公司自动注销 —— 不论原公司是自建的还是加入的（成员/管理员），
//   也不论该档案是谁建的，**本人关联到的公司一律清理**（exceptCompanyId 除外：刚加入的新公司不能删）。
//   清理口径与 dissolveCompany 一致：其他成员清 ERP 映射 / 收回内部价 / 清备注，清待处理邀请，删档案。
async function autoDissolveOwnCompanies(openid, col, exceptCompanyId) {
  // 找出本人关联的所有公司：owner / linkedOpenid / members 任一命中
  let docs = [];
  try {
    const r = await col.where(_.or([
      { ownerOpenid: openid }, { linkedOpenid: openid }, { members: openid }
    ])).limit(30).get();
    docs = (r.data || []).filter(function (x) { return x && x._id !== exceptCompanyId; });
  } catch (e) { docs = []; }
  let removed = 0;
  for (let i = 0; i < docs.length; i++) {
    const c = docs[i];
    if (!c || !c._id) continue;
    const others = (Array.isArray(c.members) ? c.members : []).filter(function (o) { return o && o !== openid; });
    for (let j = 0; j < others.length; j++) {
      try {
        await clearMemberErpMap(others[j], c);
        await resetMemberPerm(others[j]);
        await db.collection('users').where({ _openid: others[j] }).update({
          data: { remarks: '', archiveLinkedAt: null }
        }).catch(function () {});
      } catch (e) { /* 单人失败继续 */ }
    }
    try { await clearMemberErpMap(openid, c); } catch (e) { /* 映射清理失败不阻断 */ }
    try { await resetMemberPerm(openid); } catch (e) { /* 本人权限也收回 */ }
    try {
      await db.collection('companyInvites').where({ companyId: c._id, status: 'pending' }).remove();
    } catch (e) { /* 清邀请失败不挡解散 */ }
    try {
      const st = await col.doc(c._id).remove();
      if (st && st.stats && st.stats.removed) removed++;
    } catch (e) { /* 删除失败不计 */ }
  }
  return removed;
}
// 邀请/申请接收方查重（v1.6.147：对方已有公司也允许被邀请，接受时原公司自动注销 —— 不再用 blocking 拦截）。
//   joinConflictOf 仍保留（owned 表示「本人自行创建的公司」，接受时会被 autoDissolveOwnCompanies 解散）。
function joinConflictErr(conflict, self) {
  // v1.6.147：允许邀请已有公司的人 —— 一律放行（原来 blocking 非空就返回错误）。
  //   真正的冲突只保留「自己邀请自己」「已是本公司成员」这类由调用方单独处理的情况。
  return '';
}
// 成员加入公司后：同步 ERP 映射 + 授权 + 建档备注（公司已绑 ERP 才写映射）。
async function afterJoinMember(comp, openid) {
  if (erpBoundOf(comp)) await syncMapFromProfile(comp, true);
  await applyArchiveRemarks(Object.assign({}, comp, { linkedOpenid: openid }));
  await syncMemberToOwner(comp, openid);
}

/* ══════════ 公司内权限统一（2026-11-26，老板口径）══════════
   需求原话：「公司认证后，拉入的员工权限跟公司管理员不一致」。

   旧实现的两个根因（都在 ensureAuthorizedOnMerge 里）：
     ① 它只读「客户档案预设的 perm」，档案没预设就默认给工程商（只有成本价）；
        而公司管理员实际可能是经销商（成本价 + 按品牌放通的经销商价）→ 员工少一档。
     ② 它第一句是「已授权就 return」——员工自己先做过工程商认证，
        加入公司后永远停在工程商，哪怕公司是经销商。

   现口径：**成员权限完全对齐公司管理员（主账号）**，含降级。两条例外：
     · 成员本人是**超管**（isSuper）→ 永不降级（超管是平台所有者，不归任何公司管）；
     · 主账号自己没有内部价权限（未认证，纯访客）→ 不授予也不剥夺（无档可对齐）。
   v1.6.11：平台管理员档（users.role==='admin'）的成员**不再是例外** —— 他和普通员工一样
   受公司管（价目档可被公司设、可被公司降级）。主账号是超管时不抄它（它天然全品牌，抄了等于人人经销价）。

   被移出 / 自行退出 → 收回为访客价：内部价是公司档位，不跟人走。
   与 createOrder 的 aggregateCompanyAuth 区别：那是「代客开单取同公司最高权限」，
   这里是「成员日常浏览/自购的档位」，两者都收敛到主账号档后不会再打架。 */
const ROLE_W = { admin: 5, dealer: 4, wholesaler: 3, visitor: 1 };
const EMPTY_PA = { wholesale: false, dealer: false, dealerBrands: [], showStock: false };

// 双主键并集查 users（_openid ∪ openid），按 _id 去重。
// 🚨 只查 _openid 会漏「早期手工/脚本写入、只有业务字段 openid」的档案。
async function findUserDocs(openid) {
  if (!openid) return [];
  let a = [], b = [];
  try {
    const r1 = await db.collection('users').where({ _openid: openid }).get();
    a = r1.data || [];
  } catch (e) { /* 查不到按空处理 */ }
  try {
    const r2 = await db.collection('users').where({ openid: openid }).get();
    b = r2.data || [];
  } catch (e) { /* 同上 */ }
  const seen = {};
  const out = [];
  a.concat(b).forEach(function (u) {
    if (u && u._id && !seen[u._id]) { seen[u._id] = 1; out.push(u); }
  });
  return out;
}

// 权限签名：用于「值没变就不写」。品牌先排序，避免顺序不同导致每次伪差异。
function permSig(role, pa) {
  const p = pa || {};
  const brands = (p.dealerBrands || []).filter(Boolean).slice().sort();
  return JSON.stringify({
    role: role || 'visitor',
    wholesale: !!p.wholesale,
    dealer: !!p.dealer,
    dealerBrands: brands,
    showStock: !!p.showStock
  });
}

// 主账号（公司管理员）的价目档：多条档案取「最高角色 + 权限并集」，
// 与 createOrder.aggregateCompanyAuth 同口径，避免「开单价」和「浏览价」两套算法。
async function ownerTierOf(comp) {
  const owner = (comp && (comp.ownerOpenid || comp.linkedOpenid)) || '';
  if (!owner) return { skip: 'no-owner' };
  if (await isSuperOpenid(owner)) return { skip: 'owner-super' };
  const docs = await findUserDocs(owner);
  // 🚨 主账号没有 users 档案（自己建了公司但还没登录过 / 老档案只有 customers）时不能直接 return：
  //    这种情况恰恰最需要退回「档案 perm」，否则管理员在客户管理里设的档位对全公司都不生效。

  let maxRole = 'visitor';
  const pa = { wholesale: false, dealer: false, dealerBrands: [], showStock: false };
  docs.forEach(function (d) {
    const r = (d && d.role) || 'visitor';
    if ((ROLE_W[r] || 1) > (ROLE_W[maxRole] || 1)) maxRole = r;
    const p = (d && d.pricesAuthorized) || {};
    if (p.wholesale) pa.wholesale = true;
    if (p.dealer) pa.dealer = true;
    if (p.showStock) pa.showStock = true;
    (p.dealerBrands || []).forEach(function (b) {
      if (b && pa.dealerBrands.indexOf(b) < 0) pa.dealerBrands.push(b);
    });
  });

  // 注：v1.6.11 前这里是「主账号是 admin 就整家跳过」。现在 admin 不再等于超管：
  // 主账号若是平台管理员档（非超管），他的价目档从 pricesAuthorized 取（adminSetPerm 已按档写入），
  // 不再凭 role 白拿全品牌直通；只有真超管在上面 isSuperOpenid 那行就跳过了。
  const hasTier = maxRole === 'dealer' || maxRole === 'wholesaler' || pa.wholesale || pa.dealer;
  if (!hasTier) {
    // 主账号自己还没有档位（自己建公司、还没认证）→ 退回「客户管理里给这家公司预设的 perm」。
    // 那是平台管理员显式登记的档位，不认它等于后台点半天没反应。
    // 此时把该档位**也写给主账号**（见 syncMemberToOwner），否则会变成
    // 「员工按 perm 有了经销价、主账号还是访客」——又一次不一致。
    const pr = (comp && comp.perm) || {};
    const prRole = pr.role || '';
    const prBrands = (pr.dealerBrands || []).filter(Boolean);
    if (prRole === 'dealer' && prBrands.length) {
      return { role: 'dealer', from: 'perm', pa: { wholesale: true, dealer: true, dealerBrands: prBrands.slice(), showStock: !!pr.showStock } };
    }
    if (prRole === 'dealer' || prRole === 'wholesaler' || pr.wholesale) {
      return { role: 'wholesaler', from: 'perm', pa: { wholesale: true, dealer: false, dealerBrands: [], showStock: !!pr.showStock } };
    }
    return { skip: 'owner-unauthorized' };
  }

  // 🚨 只有「真放通过品牌」才算经销商：dealer=true 但品牌为空时若写成 role='dealer'，
  //    login 的角色兜底会给它补齐**全部品牌**（等于白送全品牌经销价），这里必须降为工程商。
  const role = (pa.dealer && pa.dealerBrands.length) ? 'dealer' : 'wholesaler';
  return {
    role: role,
    from: 'owner',
    pa: {
      wholesale: true,
      dealer: role === 'dealer',
      dealerBrands: role === 'dealer' ? pa.dealerBrands.slice() : [],
      showStock: !!pa.showStock
    }
  };
}

// 档位来自「档案 perm」时，把主账号也写成这一档（管理员不动），保证主账号与成员同档。
async function writeOwnerTier(comp, t) {
  const owner = (comp && (comp.ownerOpenid || comp.linkedOpenid)) || '';
  if (!owner || !t || !t.role) return 0;
  const docs = await findUserDocs(owner);
  const wantSig = permSig(t.role, t.pa);
  let n = 0;
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    if (!d || d.role === 'admin') continue;
    if (permSig(d.role, d.pricesAuthorized) === wantSig) continue;
    try {
      await db.collection('users').doc(d._id).update({
        data: {
          role: t.role,
          pricesAuthorized: t.pa,
          permSyncedAt: db.serverDate(),
          permSyncedFrom: 'archive'
        }
      });
      n++;
    } catch (e) { /* 单条失败不阻断 */ }
  }
  return n;
}

// 把单个成员的权限对齐到主账号档（tier 可复用，避免每位成员都重查主账号）。
async function syncMemberToOwner(comp, openid, tier) {
  const docs = await findUserDocs(openid);
  if (!docs.length) return { applied: 0, reason: 'no-user' };
  // v1.6.11：平台管理员档成员不再豁免 —— 只有真超管永不降级
  if (await isSuperOpenid(openid)) return { applied: 0, reason: 'super' };
  // v1.6.15：公司管理员在「我的公司 → 成员 → 权限」里手动给这位成员定过档（经销商 / 工程商 / 访客）
  // → 这是他的个人档位，不被「全员对齐主账号档」覆盖（以前下次主账号打开公司页就被改回去）。
  if (docs.some(function (d) { return d && (d.permManualTier === 'dealer' || d.permManualTier === 'wholesaler' || d.permManualTier === 'visitor'); })) {
    return { applied: 0, reason: 'manual' };
  }

  const t = tier || await ownerTierOf(comp);
  if (!t || t.skip) return { applied: 0, reason: (t && t.skip) || 'no-tier' };
  // 档位来自「档案 perm」时，先把主账号拉成同一档（只做一次，成员多时不重复写）
  if (t.from === 'perm' && !t._ownerSynced) {
    try { await writeOwnerTier(comp, t); } catch (e) { /* 不阻断 */ }
    t._ownerSynced = true;
  }

  const wantSig = permSig(t.role, t.pa);
  let applied = 0;
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    // v1.6.11：平台管理员档成员保留 role='admin'（仅改 pricesAuthorized 对齐公司档），
    // 不把管理后台身份冲成工程商/访客。
    const wantRole = d.role === 'admin' ? 'admin' : t.role;
    if (permSig(wantRole, d.pricesAuthorized) === permSig(wantRole, t.pa)) continue;   // 已一致：不产生写
    try {
      const data = d.role === 'admin'
        ? { pricesAuthorized: t.pa, permSyncedAt: db.serverDate(), permSyncedFrom: 'company' }
        : { role: t.role, pricesAuthorized: t.pa, permSyncedAt: db.serverDate(), permSyncedFrom: 'company' };
      await db.collection('users').doc(d._id).update({ data: data });
      applied++;
    } catch (e) { /* 单条失败不阻断其它成员 */ }
  }
  return { applied: applied, role: t.role };
}

// 全员对齐（主账号开公司页、公司绑 ERP 时调用）。幂等：只有差异才写。
async function syncAllMembers(comp) {
  const owner = (comp && (comp.ownerOpenid || comp.linkedOpenid)) || '';
  const ms = memberOpenidsOf(comp).filter(function (o) { return o && o !== owner; });
  if (!ms.length) return { applied: 0, scanned: 0 };
  const tier = await ownerTierOf(comp);
  if (!tier || tier.skip) return { applied: 0, scanned: ms.length, skipped: (tier && tier.skip) || 'no-tier' };
  let applied = 0;
  for (let i = 0; i < ms.length; i++) {
    try {
      const r = await syncMemberToOwner(comp, ms[i], tier);
      applied += r.applied || 0;
    } catch (e) { /* 单个失败不阻断 */ }
  }
  return { applied: applied, scanned: ms.length, role: tier.role };
}

// 被移出 / 自行退出：收回内部价（含库存查看）。管理员账号不动。
async function resetMemberPerm(openid) {
  const docs = await findUserDocs(openid);
  let applied = 0;
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    if (!d) continue;
    // v1.6.11：平台管理员档成员离开公司同样收回内部价（只保留 role='admin' 的管理身份）
    if (await isSuperOpenid(openid)) continue;
    if (permSig(d.role, d.pricesAuthorized) === permSig('visitor', EMPTY_PA)) continue;
    try {
      await db.collection('users').doc(d._id).update({
        data: {
          role: 'visitor',
          pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [], showStock: false },
          permSyncedAt: db.serverDate(),
          permSyncedFrom: 'company-left',
          permManualTier: ''   // v1.6.15：离开公司 → 手动档标记一并清掉（下次按公司档对齐）
        }
      });
      applied++;
    } catch (e) { /* 单条失败继续 */ }
  }
  return applied;
}
// 成员离开/被移除：只清「正是该公司档案」的那条 ERP 映射，别误删其本人别的绑定。
// v1.6.60：原实现用 forEach(async …) 不 await —— 循环里的删除没跑完函数就返回了，
// 且条件只比 name / btypeid；现在逐条 await，并按 name / btypeid / erpCode 三选一命中即删。
async function clearMemberErpMap(openid, comp) {
  let removed = 0;
  if (!openid) return 0;
  try {
    const r = await db.collection('erpCustomers').where({ _openid: openid }).get();
    const rows = r.data || [];
    const compName = normCustKey(comp && comp.erpName);
    const compCode = normCustKey(comp && comp.erpCode);
    const compBid = String((comp && comp.erpBtypeid) || '').trim();
    for (let i = 0; i < rows.length; i++) {
      const m = rows[i];
      if (!m || !m._id) continue;
      const mName = normCustKey(m.erpName);
      const mCode = normCustKey(m.erpCode);
      const mBid = String(m.btypeid || '').trim();
      const same = (!!compName && compName === mName) ||
        (!!compCode && compCode === mCode) ||
        (!!compBid && compBid === mBid);
      if (!same) continue;
      try {
        await db.collection('erpCustomers').doc(m._id).remove();
        removed++;
      } catch (e) { /* 单条失败继续 */ }
    }
  } catch (e) { /* 映射集合不可用不阻断 */ }
  return removed;
}
function genInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去歧义字符
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// 档案保存后，把 ERP 绑定状态同步到用户映射（ERP 对接那边）。
// 🚨 多成员：给 members 每一位成员各写一条（同一 btypeid），注册用户自己下单才能拿到 btypeid。
async function syncMapFromProfile(c, bind) {
  const openids = memberOpenidsOf(c);
  if (!openids.length) return 0;
  try { await ensureCollection('erpCustomers'); } catch (e) {}
  let touched = 0;
  for (const openid of openids) {
    if (!openid) continue;
    try {
      const r = await db.collection('erpCustomers').where({ _openid: openid }).get();
      if (!bind) {
        if (!r.data || !r.data.length) continue;
        const cur = r.data[0];
        const same = normCustKey(c.erpName) === normCustKey(cur.erpName) ||
          (c.erpBtypeid && cur.btypeid && c.erpBtypeid === cur.btypeid);
        if (!same) continue;
        await db.collection('erpCustomers').doc(cur._id).remove();
        touched++;
      } else {
        const patch = {
          erpName: c.erpName || '',
          erpCode: c.erpCode || '',
          btypeid: c.erpBtypeid || '',
          erpEtypeid: c.erpEtypeid || '',
          erpEtypeName: c.erpEtypeName || '',
          updatedAt: db.serverDate()
        };
        if (r.data && r.data.length) {
          await db.collection('erpCustomers').doc(r.data[0]._id).update({ data: patch });
        } else {
          await db.collection('erpCustomers').add({
            data: Object.assign({ _openid: openid }, patch, { createdAt: db.serverDate() })
          });
        }
        touched++;
      }
    } catch (e) { /* 单条失败不阻断其他成员 */ }
  }
  return touched;
}

// ===== 用户端公司管理 =====
const USER_COMPANY_ACTIONS = {
  createCompany: 1, myCompany: 1, inviteByPhone: 1, acceptInvite: 1, declineInvite: 1,
  genInviteCode: 1, joinByCode: 1, approveJoin: 1, rejectJoin: 1, removeMember: 1, leaveCompany: 1,
  deleteInvite: 1,
  setMemberPerm: 1,  // v1.5.97 公司管理员（创建者）给成员设权限档
  setCompanyAdmin: 1, // v1.5.99 创建者把成员提为「公司管理员」（可进管理后台 / 自配 ERP 账号）
  updateCompany: 1,   // v1.5.100 公司管理员编辑公司信息（名称 / 联系人 / 电话 / 地址）
  dissolveCompany: 1  // v1.5.100 创建者注销公司（清成员关联与权限、关待处理邀请、删档案）
};

// 成员档位标签（v1.5.97）：公司页成员列表展示 + 权限面板当前档回显。
// v1.6.11：平台管理员档（role==='admin'）不再单独标 —— 他也按 pricesAuthorized 归属访客/工程商/经销商档，
// 和普通员工同一套口径；超管不归公司管（isSuper 由调用方标）。
function tierOfUser(u) {
  if (!u) return { key: 'visitor', text: '访客' };
  const pa = u.pricesAuthorized || {};
  if (u.role === 'dealer' || (pa.dealer && Array.isArray(pa.dealerBrands) && pa.dealerBrands.length)) {
    return { key: 'dealer', text: '经销商' };
  }
  if (u.role === 'wholesaler' || pa.wholesale) return { key: 'wholesaler', text: '工程商' };
  return { key: 'visitor', text: '访客' };
}

// 全部商品品牌（经销商「全品牌放通」用）：与 claimAdmin 的 getAllBrands 同口径
async function getAllBrandsSafe() {
  try {
    const r = await db.collection('products').field({ brand: true }).limit(1000).get();
    const set = {};
    (r.data || []).forEach(function (p) {
      const b = String((p && p.brand) || '').trim();
      if (b) set[b] = 1;
    });
    return Object.keys(set);
  } catch (e) { return []; }
}
async function handleUserCompany(ev, OPENID, col) {
  try {
    switch (ev.action) {
      case 'createCompany': {
        const company = clean(ev.company, 80);
        if (!company) return { success: false, errMsg: '公司名称必填' };
        if (await alreadyInOtherCompany(OPENID, col)) {
          return { success: false, errMsg: '你已属于一家公司，请先退出再加入 / 创建' };
        }
        await ensureCollection('companyInvites');
        const res = await col.add({
          data: {
            company: company,
            name: clean(ev.name, 30),
            ownerOpenid: OPENID,
            members: [OPENID],
            admins: [OPENID],                // 公司管理员名单（v1.5.99）：创建者默认在内，可把成员提为管理员
            linkedOpenid: OPENID,            // 兼容旧链路（可见性 / 开单认领）
            phone: clean(ev.phone, 20),
            address: clean(ev.address, 200),
            erpBtypeid: '', erpName: '', erpCode: '',
            erpEtypeid: '', erpEtypeName: '',
            createdBy: 'user',
            createdAt: db.serverDate(), updatedAt: db.serverDate()
          }
        });
        return { success: true, id: res._id };
      }
      case 'myCompany': {
        const c = await findMyCompany(OPENID, col);
        if (!c) {
          // 未加入任何公司：把发给本人的待接受邀请也带回（手机号邀请）
          const inv = await db.collection('companyInvites')
            .where({ toOpenid: OPENID, status: 'pending' }).limit(50).get();
          const received = (inv.data || []).map(function (x) {
            return {
              id: x._id, companyName: x.companyName || '', fromOpenid: x.fromOpenid || '',
              type: x.type, createdAt: x.createdAt, oldCompanyName: x.toOldCompany || ''
            };
          });
          return { success: true, company: null, receivedInvites: received };
        }
        let isOwner = c.ownerOpenid === OPENID;
        const memberOpenids = memberOpenidsOf(c);
        // 自愈（v1.5.107）：创建者字段悬空 —— ownerOpenid 已不在成员名单里
        //（历史测试移交/退出后数据漂移的典型症状：真创建者进来只剩「成员视图」，
        // 编辑/邀请/移交全部消失，成员数还显示正常）。此时把当前成员扶正为创建者：
        // 写库 + 内存同步，下次进来直接命中 isOwner。扶正动作只对本次请求者生效。
        if (!isOwner && memberOpenids.indexOf(OPENID) >= 0 && memberOpenids.indexOf(c.ownerOpenid) < 0) {
          const nextAdmins = (Array.isArray(c.admins) ? c.admins : []).filter(Boolean);
          if (nextAdmins.indexOf(OPENID) < 0) nextAdmins.unshift(OPENID);
          try {
            await col.doc(c._id).update({
              data: { ownerOpenid: OPENID, linkedOpenid: OPENID, members: memberOpenids, admins: nextAdmins, updatedAt: db.serverDate() }
            });
            c.ownerOpenid = OPENID; c.linkedOpenid = OPENID; c.members = memberOpenids; c.admins = nextAdmins;
            isOwner = true;
          } catch (e) { /* 自愈失败不挡页面，按原身份返回 */ }
        }
        // 主账号打开公司页 = 一次「全员对账」时机：管理员刚在客户管理改过自己的档位，
        // 成员在这里补齐；也是历史不一致数据的**自愈入口**（幂等，只有差异才写）。
        // 60 秒内不重复扫：本页 onShow 与下拉刷新都会走到这里。
        if (isOwner && memberOpenids.length > 1) {
          const lastAt = Number(c.permSyncAt || 0);
          if (!lastAt || Date.now() - lastAt > 60000) {
            try {
              await syncAllMembers(c);
              await col.doc(c._id).update({ data: { permSyncAt: Date.now() } });
            } catch (e) { /* 对账失败不挡页面 */ }
          }
        }
        const us = await db.collection('users').where({ _openid: _.in(memberOpenids) })
          .field({ _openid: true, company: true, realName: true, userInfo: true, phone: true, role: true, pricesAuthorized: true, isSuper: true }).limit(100).get();
        const umap = {};
        for (let ui = 0; ui < (us.data || []).length; ui++) {
          const u = us.data[ui];
          const t = tierOfUser(u);
          const isCompanyAdmin = (c.admins || []).indexOf(u._openid) >= 0;
          const sup = u.isSuper === true || (await isSuperOpenid(u._openid));
          umap[u._openid] = {
            openid: u._openid,
            name: (u.userInfo && u.userInfo.nickName) || u.realName || u.company || '未命名',
            phone: u.phone || '',
            // 价目档位（访客 / 工程商 / 经销商）：只用于「权限」设置与副标题，不再当作成员身份展示。
            // v1.6.11：平台管理员档也归到实际价目档（admin 不再是「公司管不了」的档）。
            tierKey: t.key, tierText: t.text,
            isCompanyAdmin: isCompanyAdmin,
            // v1.5.165：成员身份只看公司内角色 —— 公司管理员 / 员工。
            roleText: isCompanyAdmin ? '公司管理员' : '员工',
            // v1.6.11：超管（平台所有者）不归公司管，前端据此隐藏「权限」按钮；普通 admin 档员工照常受管。
            isSuper: sup,
            isPlatformAdmin: u.role === 'admin'
          };
        }
        const members = memberOpenids.map(function (o) {
          return umap[o] || { openid: o, name: '未注册', phone: '', tierKey: 'visitor', tierText: '访客', isCompanyAdmin: false, roleText: '员工', isSuper: false, isPlatformAdmin: false };
        });
        let invites = [];
        if (isOwner || isCompanyManager(c, OPENID)) {
          const inv = await db.collection('companyInvites')
            .where({ companyId: c._id, status: 'pending' }).limit(100).get();
          invites = (inv.data || []).map(function (x) {
            return {
              id: x._id, type: x.type, phone: x.phone || '', toOpenid: x.toOpenid || '',
              code: x.code || '', companyName: x.companyName || '', createdAt: x.createdAt
            };
          });
        }
        // v1.6.147：任何「已有公司」的人也可能收到别家公司邀请（对方已属于其他公司不再拦截）——
        //   一律把待接受邀请带回，前端在「我的公司」顶部展示，接受即自动注销原公司。
        let receivedInvites = [];
        try {
          const inv2 = await db.collection('companyInvites')
            .where({ toOpenid: OPENID, status: 'pending' }).limit(50).get();
          receivedInvites = (inv2.data || []).map(function (x) {
            return {
              id: x._id, companyName: x.companyName || '', fromOpenid: x.fromOpenid || '',
              type: x.type, createdAt: x.createdAt,
              // v1.6.147：对方原公司名（接受后原公司自动注销的提示）
              oldCompanyName: x.toOldCompany || (c && c.company) || ''
            };
          });
        } catch (e) { receivedInvites = []; }
        return {
          success: true,
          receivedInvites: receivedInvites,
          company: {
            id: c._id, company: c.company, name: c.name || '', phone: c.phone || '',
            address: c.address || '', erpBound: erpBoundOf(c), ownerOpenid: c.ownerOpenid,
            isOwner: isOwner, members: members, invites: invites,
            companyAdmin: isOwner || (c.admins || []).indexOf(OPENID) >= 0,
            // v1.6.60：公司级「平台管理员权限」已下线（不再返回 platformAdmin）。
            // platformAdminBySuper 仅表示「当前访问者是超管」→ 成员管理里显示逐个成员的
            // 「设为 / 取消平台管理员」按钮；平台管理员是个人身份，不属于公司。
            platformAdminBySuper: await isSuperOpenid(OPENID)
          }
        };
      }
      case 'inviteByPhone': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可邀请' };
        const phone = clean(ev.phone, 20);
        if (!/^1\d{10}$/.test(phone)) return { success: false, errMsg: '请输入有效的 11 位手机号' };
        const u = (await db.collection('users').where({ phone: phone }).limit(1).get()).data[0];
        if (!u || !u._openid) return { success: false, errMsg: '该手机号尚未注册小程序，可改用邀请码' };
        const target = u._openid;
        if (target === OPENID) return { success: false, errMsg: '不能邀请自己' };
        if ((c.members || []).indexOf(target) >= 0) return { success: false, errMsg: '对方已是本公司成员' };
        // v1.6.147：对方已有公司也允许邀请 —— 不再拦截「对方已属于其他公司」。
        //   接受时原公司自动注销（见 acceptInvite → autoDissolveOwnCompanies 扩展）。
        const targetConflict = await joinConflictOf(target, col, c._id);
        // 记录对方原公司名（给前端「接受后原公司自动注销」提示用；没有则为空）
        const targetOldCompany = (targetConflict.blocking[0] && targetConflict.blocking[0].company)
          || (targetConflict.owned[0] && targetConflict.owned[0].company) || '';
        await ensureCollection('companyInvites');
        const dup = await db.collection('companyInvites')
          .where({ companyId: c._id, phone: phone, status: 'pending' }).limit(1).get();
        if ((dup.data || []).length) return { success: true, already: true, id: dup.data[0]._id };
        const res = await db.collection('companyInvites').add({
          data: {
            companyId: c._id, companyName: c.company, fromOpenid: OPENID, toOpenid: target,
            phone: phone, type: 'phone', status: 'pending',
            toOldCompany: targetOldCompany,   // v1.6.147：对方原公司名（接受后自动注销的提示）
            createdAt: db.serverDate(), expireAt: Date.now() + 7 * 86400000
          }
        });
        return { success: true, id: res._id };
      }
      case 'acceptInvite': {
        const id = clean(ev.id, 64);
        if (!id) return { success: false, errMsg: '缺少邀请 id' };
        const inv = (await db.collection('companyInvites').doc(id).get().catch(function () { return null; }));
        const iv = inv && inv.data;
        if (!iv) return { success: false, errMsg: '邀请不存在' };
        if (iv.toOpenid !== OPENID) return { success: false, errMsg: '这不是发给你的邀请' };
        if (iv.status !== 'pending') return { success: false, errMsg: '邀请已处理' };
        const cdoc = (await col.doc(iv.companyId).get().catch(function () { return null; }));
        const comp = cdoc && cdoc.data;
        if (!comp) return { success: false, errMsg: '公司不存在' };
        // v1.6.147：对方已有公司也允许接受 —— 不再因「已属其他公司」拦截；
        //   接受后原公司自动注销（autoDissolveOwnCompanies 覆盖 自建 + 加入的所有关联公司；
        //   排除刚加入的新公司 iv.companyId，避免误删）。
        const dissolved = await autoDissolveOwnCompanies(OPENID, col, iv.companyId);
        const members = (comp.members || []).filter(Boolean);
        if (members.indexOf(OPENID) < 0) members.push(OPENID);
        await col.doc(comp._id).update({ data: { members: members, updatedAt: db.serverDate() } });
        await db.collection('companyInvites').doc(id).update({ data: { status: 'accepted', acceptedAt: db.serverDate() } });
        const comp2 = (await col.doc(comp._id).get()).data;
        await afterJoinMember(comp2, OPENID);
        return { success: true, dissolved: dissolved > 0, dissolvedCount: dissolved };
      }
      case 'declineInvite': {
        const id = clean(ev.id, 64);
        if (!id) return { success: false, errMsg: '缺少邀请 id' };
        const inv = (await db.collection('companyInvites').doc(id).get().catch(function () { return null; }));
        const iv = inv && inv.data;
        if (!iv) return { success: false, errMsg: '邀请不存在' };
        if (iv.toOpenid !== OPENID) return { success: false, errMsg: '无权操作' };
        await db.collection('companyInvites').doc(id).update({ data: { status: 'rejected', rejectedAt: db.serverDate() } });
        return { success: true };
      }
      case 'genInviteCode': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可生成邀请码' };
        await ensureCollection('companyInvites');
        let code = genInviteCode();
        // 极小概率撞码：重试几次
        for (let t = 0; t < 5; t++) {
          const hit = (await db.collection('companyInvites').where({ code: code, status: 'pending' }).limit(1).get()).data[0];
          if (!hit) break;
          code = genInviteCode();
        }
        const res = await db.collection('companyInvites').add({
          data: {
            companyId: c._id, companyName: c.company, fromOpenid: OPENID, toOpenid: '',
            phone: '', type: 'code', code: code, status: 'pending',
            createdAt: db.serverDate(), expireAt: Date.now() + 7 * 86400000
          }
        });
        return { success: true, code: code, id: res._id };
      }
      case 'joinByCode': {
        const code = clean(ev.code, 20);
        if (!code) return { success: false, errMsg: '请输入邀请码' };
        const inv = (await db.collection('companyInvites').where({ code: code, type: 'code', status: 'pending' }).limit(1).get()).data[0];
        if (!inv) return { success: false, errMsg: '邀请码无效或已失效' };
        if (inv.expireAt && inv.expireAt < Date.now()) return { success: false, errMsg: '邀请码已过期' };
        // v1.6.147：已有公司也可申请加入（批准时自动注销原公司）；不再因已属公司拦截
        const conflict = await joinConflictOf(OPENID, col, inv.companyId);
        await db.collection('companyInvites').doc(inv._id).update({
          data: { toOpenid: OPENID, requestedAt: db.serverDate() }
        });
        // 原公司提示：优先 covered 的自建公司名，再 blocking（已加入的其他公司）
        const _old = (conflict.owned[0] && conflict.owned[0].company)
          || (conflict.blocking[0] && conflict.blocking[0].company) || '';
        return {
          success: true, pending: true, companyName: inv.companyName || '',
          willDissolve: !!(conflict.owned.length || conflict.blocking.length),
          dissolveName: _old
        };
      }
      case 'approveJoin': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可审批' };
        const id = clean(ev.id, 64);
        const inv = (await db.collection('companyInvites').doc(id).get().catch(function () { return null; }));
        const iv = inv && inv.data;
        if (!iv || iv.companyId !== c._id) return { success: false, errMsg: '邀请不存在' };
        if (iv.status !== 'pending') return { success: false, errMsg: '该申请已处理' };
        // v1.5.165：只有「邀请码 → 对方主动申请加入」才走审批。手机号邀请由对方本人点「接受」
        // 即自动加入（acceptInvite），管理员不能代批 —— 否则员工还没同意就被拉进公司。
        if (iv.type !== 'code') {
          return { success: false, errMsg: '手机号邀请由对方确认后自动加入，无需批准' };
        }
        const target = iv.toOpenid;
        if (!target) return { success: false, errMsg: '对方尚未打开邀请' };
        if (target === OPENID) return { success: false, errMsg: '不能审批自己的申请' };
        if ((c.members || []).indexOf(target) >= 0) {
          await db.collection('companyInvites').doc(id).update({ data: { status: 'accepted' } });
          return { success: false, errMsg: '对方已是成员' };
        }
        // v1.6.147：对方已有公司也允许批准加入 —— 批准时自动注销其原公司，以员工加入本公司
        //   （autoDissolveOwnCompanies 覆盖 自建 + 加入的所有关联公司；排除本公司 c._id）
        const dissolved = await autoDissolveOwnCompanies(target, col, c._id);
        const members = (c.members || []).filter(Boolean);
        members.push(target);
        await col.doc(c._id).update({ data: { members: members, updatedAt: db.serverDate() } });
        await db.collection('companyInvites').doc(id).update({ data: { status: 'accepted', acceptedAt: db.serverDate() } });
        const comp2 = (await col.doc(c._id).get()).data;
        await afterJoinMember(comp2, target);
        return { success: true, dissolved: dissolved > 0, dissolvedCount: dissolved };
      }
      case 'rejectJoin': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可审批' };
        const id = clean(ev.id, 64);
        const inv = (await db.collection('companyInvites').doc(id).get().catch(function () { return null; }));
        const iv = inv && inv.data;
        if (!iv || iv.companyId !== c._id) return { success: false, errMsg: '邀请不存在' };
        if (iv.type !== 'code') return { success: false, errMsg: '手机号邀请请用「撤回」取消' };
        await db.collection('companyInvites').doc(id).update({ data: { status: 'rejected', rejectedAt: db.serverDate() } });
        return { success: true };
      }
      case 'removeMember': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可移除成员' };
        const openid = clean(ev.openid, 64);
        if (!openid) return { success: false, errMsg: '缺少成员 openid' };
        if (openid === c.ownerOpenid) return { success: false, errMsg: '不能移除公司管理员（请先转让或解散）' };
        const members = (c.members || []).filter(function (o) { return o && o !== openid; });
        await col.doc(c._id).update({ data: { members: members, updatedAt: db.serverDate() } });
        await clearMemberErpMap(openid, c);
        // 被移出即失去内部价（成本价 / 经销商价 / 库存）：公司档位不跟人走。
        // 不清这一步的话，离职员工照样能看成本价 —— 也是本次一并修掉的漏洞。
        await resetMemberPerm(openid);
        await db.collection('users').where({ _openid: openid }).update({
          data: { remarks: '', archiveLinkedAt: null }
        }).catch(function () { /* 不阻断 */ });
        return { success: true };
      }
      case 'leaveCompany': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (c.ownerOpenid === OPENID) {
          const others = (c.members || []).filter(function (o) { return o && o !== OPENID; });
          const newOwner = others[0] || '';
          // v1.5.101 超级管理员随移交一并过户：老主账号退出即从 admins 除名，
          // 新主账号必然入列 —— 公司内自始至终只有一位「创建者级」管理员。
          // 不清老主账号的话，isCompanyAdminOpenid 还会认他，等于移交了身份没移交权限。
          const admins = (c.admins || []).filter(function (o) { return o && o !== OPENID; });
          if (newOwner && admins.indexOf(newOwner) < 0) admins.push(newOwner);
          await col.doc(c._id).update({
            data: { ownerOpenid: newOwner, linkedOpenid: newOwner, members: others, admins: admins, updatedAt: db.serverDate() }
          });
          // 移交 = 连权限一起交出去：老主账号的公司关联与 ERP 映射一并清掉
          // （个人认证主体的档案不动，那跟公司无关）。
          await clearMemberErpMap(OPENID, c);
          await db.collection('users').where({ _openid: OPENID }).update({
            data: { remarks: '', archiveLinkedAt: null }
          }).catch(function () { /* 不阻断 */ });
          return { success: true, transferred: !!newOwner };
        }
        const members = (c.members || []).filter(function (o) { return o && o !== OPENID; });
        await col.doc(c._id).update({ data: { members: members, updatedAt: db.serverDate() } });
        await clearMemberErpMap(OPENID, c);
        // 自己退出公司：同样收回内部价（口径与「被移出」一致）。
        // 主账号退出走的是上面的转让分支，不动其个人权限（他是认证主体）。
        await resetMemberPerm(OPENID);
        await db.collection('users').where({ _openid: OPENID }).update({
          data: { remarks: '', archiveLinkedAt: null }
        }).catch(function () { /* 不阻断 */ });
        return { success: true };
      }
      case 'deleteInvite': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可删除邀请' };
        const id = clean(ev.id, 64);
        if (!id) return { success: false, errMsg: '缺少邀请 id' };
        const inv = (await db.collection('companyInvites').doc(id).get().catch(function () { return null; }));
        const iv = inv && inv.data;
        if (!iv || iv.companyId !== c._id) return { success: false, errMsg: '邀请不存在' };
        if (iv.status !== 'pending') return { success: false, errMsg: '该邀请已处理，无需删除' };
        await db.collection('companyInvites').doc(id).remove();
        return { success: true };
      }
      // v1.5.97 公司内统一权限管理：公司创建者（默认公司管理员）给成员设权限档。
      // 档位：visitor=访客（收回内部价） / wholesaler=工程商（可见成本价） / dealer=经销商（全品牌经销商价）。
      // v1.6.11：平台管理员档（users.role==='admin'）成员与普通员工一样归公司管：
      //   改的是 pricesAuthorized（价目授权），role 保留 'admin'（管理后台身份不动，别把他后台权限弄丢）；
      //   只有真超管不可被公司改；不能改自己。
      case 'setMemberPerm': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (!isCompanyManager(c, OPENID)) return { success: false, errMsg: '仅公司管理员可设置成员权限' };
        const target = clean(ev.openid, 64);
        if (!target || (c.members || []).indexOf(target) < 0) return { success: false, errMsg: '对方不是本公司成员' };
        if (target === OPENID) return { success: false, errMsg: '不能修改自己的权限' };
        const tier = ev.tier;
        if (['visitor', 'wholesaler', 'dealer'].indexOf(tier) < 0) return { success: false, errMsg: '未知的权限档' };
        const docs = await findUserDocs(target);
        if (!docs.length) return { success: false, errMsg: '该成员尚未注册，无法设置权限' };
        if (await isSuperOpenid(target)) return { success: false, errMsg: '超级管理员不归公司管理，无法设置权限' };
        const pa = tier === 'visitor'
          ? { wholesale: false, dealer: false, dealerBrands: [], showStock: false }
          : { wholesale: true, dealer: tier === 'dealer', dealerBrands: tier === 'dealer' ? await getAllBrandsSafe() : [], showStock: false };
        const role = tier === 'dealer' ? 'dealer' : (tier === 'wholesaler' ? 'wholesaler' : 'visitor');
        let applied = 0;
        for (let i = 0; i < docs.length; i++) {
          const d = docs[i];
          if (!d) continue;
          try {
            // 平台管理员档：只改价目授权，role 保留 'admin'（后台身份不等于价目档）
            // v1.6.15：同时记 permManualTier（手动定档）→ 全员对齐时尊重这个档，不再被主账号覆盖。
            const data = d.role === 'admin'
              ? { pricesAuthorized: pa, permManualTier: tier, permManualAt: db.serverDate(), permSyncedAt: db.serverDate(), permSyncedFrom: 'company-owner' }
              : { role: role, pricesAuthorized: pa, permManualTier: tier, permManualAt: db.serverDate(), permSyncedAt: db.serverDate(), permSyncedFrom: 'company-owner' };
            await db.collection('users').doc(d._id).update({ data: data });
            applied++;
          } catch (e) { /* 单条失败继续 */ }
        }
        if (!applied) return { success: false, errMsg: '档案不可写，未做修改' };
        return { success: true, applied: applied, tier: tier };
      }
      case 'setCompanyAdmin': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (c.ownerOpenid !== OPENID) return { success: false, errMsg: '仅公司创建者可设置公司管理员' };
        const target = clean(ev.openid, 64);
        if (!target || (c.members || []).indexOf(target) < 0) return { success: false, errMsg: '对方不是本公司成员' };
        if (target === OPENID) return { success: false, errMsg: '不能修改自己的管理员身份' };
        // v1.6.11：平台管理员档成员也可以被提为 / 取消「公司管理员」（admin 不再豁免公司管理）；
        // 只有超管本人不归公司管。
        if (await isSuperOpenid(target)) return { success: false, errMsg: '超级管理员不归公司管理' };
        const cur = c.admins || [];
        const has = cur.indexOf(target) >= 0;
        const want = !!ev.on;
        if (has === want) return { success: true, on: want };
        const next = want ? cur.concat([target]) : cur.filter(function (o) { return o !== target; });
        await col.doc(c._id).update({ data: { admins: next, updatedAt: db.serverDate() } });
        return { success: true, on: want };
      }
      // v1.5.100 公司信息编辑：公司管理员（创建者 / 被提名人）可改公司名、联系人、电话、地址
      case 'updateCompany': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (c.ownerOpenid !== OPENID && (c.admins || []).indexOf(OPENID) < 0) {
          return { success: false, errMsg: '仅公司管理员可编辑公司信息' };
        }
        const company = clean(ev.company, 80);
        if (!company) return { success: false, errMsg: '公司名称必填' };
        await col.doc(c._id).update({
          data: {
            company: company, name: clean(ev.name, 30),
            phone: clean(ev.phone, 20), address: clean(ev.address, 200),
            updatedAt: db.serverDate()
          }
        });
        return { success: true };
      }
      // v1.5.100 注销公司：仅创建者。逐个清成员 ERP 映射与内部价、清成员公司关联备注，
      // 关闭待处理邀请，最后删除公司档案。邀请码 / 申请一并失效。
      case 'dissolveCompany': {
        const c = await findMyCompany(OPENID, col);
        if (!c) return { success: false, errMsg: '你不在任何公司' };
        if (c.ownerOpenid !== OPENID) return { success: false, errMsg: '仅公司创建者可注销公司' };
        const others = (c.members || []).filter(function (o) { return o && o !== OPENID; });
        for (let i = 0; i < others.length; i++) {
          try {
            await clearMemberErpMap(others[i], c);
            await resetMemberPerm(others[i]);
            await db.collection('users').where({ _openid: others[i] }).update({
              data: { remarks: '', archiveLinkedAt: null }
            }).catch(function () { /* 不阻断 */ });
          } catch (e) { /* 单人失败继续 */ }
        }
        try {
          await db.collection('companyInvites')
            .where({ companyId: c._id, status: 'pending' }).remove();
        } catch (e) { /* 清邀请失败不挡注销 */ }
        await col.doc(c._id).remove();
        return { success: true, removed: others.length };
      }
      default:
        return { success: false, errMsg: '未知 action：' + (ev.action || '(空)') };
    }
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e) };
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  const ev = event || {};
  const col = db.collection('customers');
  await ensureCollection('customers');

  // 用户端「公司管理」动作：不需要管理员，各自内部按「本人是否主账号 / 成员」鉴权
  if (USER_COMPANY_ACTIONS[ev.action]) {
    return await handleUserCompany(ev, OPENID, col);
  }

  const admin = await isAdminOpenid(OPENID);
  if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
  try {
    switch (ev.action) {
      case 'list': {
        // ⚠️ 性能：三个数据源（客户档案 / 注册用户 / ERP 映射）**并发**拉取。
        //   原来是串行三次往返，进页面要等 3 个 RTT 才出列表，表现为「长时间加载」。
        //   另外 users 只取页面真正用得上的字段（原来整文档拉，无用字段拖慢传输与解析）。
        // ⚠️ 云函数端 db.get() 单次上限就是 100 条，写 limit(1000) **不会多拿，
        //    只会静默截断**（项目在 adminGetUsers 里已经踩过一次）。
        //    这里原来写成 LU = 1000 → 永远只返回前 100 个注册用户，
        //    正是「部分注册用户在管理员页面找不到」的根因。
        const LIMIT = 100;
        const LU = 100;
        const USER_FIELDS = {
          _openid: true, company: true, realName: true, name: true, phone: true,
          role: true, pricesAuthorized: true, userInfo: true, remarks: true, staffRemark: true, certApply: true
        };
        // 关键词：服务端模糊搜 users。
        // ⚠️ 为什么需要它：前端列表是「拉全量 → 本地过滤」，一旦全量这一环漏了人
        //    （分页、字段裁剪、老数据缺 _openid），本地再怎么搜都搜不到 ——
        //    表现为「明明是注册用户，在客户管理里就是看不见」。
        //    带上 kw 时服务端直接在 users 上正则匹配，兜住这条链路。
        const kw = clean(ev.kw, 40);
        const [list, allUsers, erpMaps] = await Promise.all([
          (async function () {
            let out = [];
            for (let skip = 0; skip <= 10000; skip += LIMIT) {
              const r = await col.orderBy('createdAt', 'desc').orderBy('_id', 'desc').skip(skip).limit(LIMIT).get();
              out = out.concat(r.data || []);
              if ((r.data || []).length < LIMIT) break;
            }
            return out;
          })(),
          (async function () {
            // 带出全部注册用户资料：注册客户列表就以它为准（含已被合并的），
            // 不再依赖「档案上挂的 linkedUser」—— 那条链路一旦断（用户不在前 100 条里、
            // 或档案 linkedOpenid 指向的用户查不到），该用户就会从两个列表里同时消失。
            // ⚠️ 分页必须带 orderBy：微信云开发的 skip 在无排序时顺序不保证，
            //    翻页会漏数据（第二页开始可能跳过若干条）。_id 一定存在，用它做游标。
            let out = [];
            const seen = {};
            try {
              for (let s = 0; s <= 20000; s += LU) {
                const r = await db.collection('users').field(USER_FIELDS)
                  .orderBy('_id', 'asc').skip(s).limit(LU).get();
                (r.data || []).forEach((u) => { if (u && u._id && !seen[u._id]) { seen[u._id] = 1; out.push(u); } });
                if ((r.data || []).length < LU) break;
              }
              // 关键词兜底：正则匹配公司 / 姓名 / 手机 / 微信昵称，命中即补进结果。
              // 🚨 必须连认证申请一起匹配：待认证的人注册资料常为空，公司名只写在 certApply 里，
              //    只用注册字段搜，「待认证 1」的那个人永远搜不到（2026-11-26 反馈）。
              if (kw) {
                const rx = db.RegExp({ regexp: kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), options: 'i' });
                const r = await db.collection('users').where(_.or([
                  { company: rx }, { realName: rx }, { name: rx }, { phone: rx }, { 'userInfo.nickName': rx },
                  { 'certApply.company': rx }, { 'certApply.name': rx }, { 'certApply.phone': rx },
                  { remarks: rx }
                ])).field(USER_FIELDS).limit(100).get();
                (r.data || []).forEach((u) => { if (u && u._id && !seen[u._id]) { seen[u._id] = 1; out.push(u); } });
              }
            } catch (e) {}
            return out;
          })(),
          loadErpMaps()
        ]);
        // 已合并的「手动新增客户」档案：openid → 档案。注册客户列表靠它判断「已合并」并带出 ERP 客户。
        // 🚨 v1.5.120：只认管理员手动建档（无 createdBy:'user'、无 admins）。
        //    员工自己的公司档案（我的公司）自带 linkedOpenid=主账号，绝不能当成「已合并」——
        //    否则每个公司创始人都会被标成已合并，点「取消合并」还会把他自己的公司档案解绑。
        //    另外合并进手动档案的成员可能不止 linkedOpenid 一人（linkUser 会把新成员加入 members），
        //    members 里的每个人同样识别为已合并。
        const custByLinked = {};
        list.forEach((c) => {
          if (isOwnCompanyArchive(c)) return;
          if (c.linkedOpenid) custByLinked[c.linkedOpenid] = c;
          (Array.isArray(c.members) ? c.members : []).forEach((o) => {
            if (o && !custByLinked[o]) custByLinked[o] = c;
          });
        });
        const userMap = {};
        allUsers.forEach((u) => {
          if (!u._openid) return;
          const pa = u.pricesAuthorized || {};
          userMap[u._openid] = {
            openid: u._openid,
            company: u.company || '',
            name: u.realName || u.name || '',
            nick: (u.userInfo && u.userInfo.nickName) || '',
            phone: u.phone || '',
            role: u.role || 'visitor',
            wholesale: !!pa.wholesale,
            dealerBrands: pa.dealerBrands || []
          };
        });
        list.forEach((c) => {
          c.linkedUser = c.linkedOpenid ? (userMap[c.linkedOpenid] || null) : null;
          // 告诉前端：这是员工自己的公司档案，不是「手动新增客户」，不进手动列表、不参与合并/取消合并
          c.isOwnCompany = isOwnCompanyArchive(c);
        });
        // 公司内部身份：
        // 创始人 = 用户「自行创建」的公司档案（我的公司 / createdBy:'user'）的创建者 ownerOpenid。
        //   ⚠️ v1.5.157 修正：v1.5.155 曾把「手动建档档案的主账号 linkedOpenid」也算创始人，
        //   结果同一家公司既有自建档案又有手动建档档案（学诚 / 齐享 / 测试）时，
        //   前端按公司名并到一张卡 → 出现两个创始人。手动建档是管理员录入的客户资料，
        //   其关联账号不是「创建公司的人」，只能算管理员 / 员工。规则回归：谁创建公司谁是创始人。
        // 管理员 = admins 名单，其余 = 员工。
        const companyRoles = {};
        // v1.5.154：「我的公司」档案里的公司名（openid → 公司名）。
        // 创始人/成员在 users 里填的公司名常留空或写别名（例：齐享的创始人资料里 company 为空），
        // 前端仅按 users.company 分组会把创始人单独拆成一张卡（卡名还是他的姓名），
        // 真正的公司卡就看不到创始人了。带出 ownCompany 让前端按公司档案名归并。
        const ownCompanyBy = {};
        list.forEach(function (c) {
          const isOwn = isOwnCompanyArchive(c);
          const owner = primaryOpenidOf(c);
          const admins = Array.isArray(c.admins) ? c.admins : [];
          const members = Array.isArray(c.members) ? c.members : [];
          // 创始人只认「用户自己创建的公司」档案的创建者；手动建档档案的主账号不标创始人。
          if (isOwn && owner) companyRoles[owner] = 'founder';
          admins.forEach(function (o) {
            if (o && companyRoles[o] !== 'founder') companyRoles[o] = 'admin';
          });
          members.forEach(function (o) {
            if (o && !companyRoles[o]) companyRoles[o] = 'member';
          });
          // ownCompany 只记「我的公司」档案：手动建档公司不参与前端按档案名归并
          if (!isOwn) return;
          const compName = String(c.company || '').trim();
          if (compName) {
            [owner].concat(admins, members).forEach(function (o) {
              if (o && !ownCompanyBy[o]) ownCompanyBy[o] = compName;
            });
          }
        });
        // 关联的注册账号**现在还在不在 users 里**。
        // ⚠️ 为什么必须算：删除注册用户时我们**保留**档案的 linkedOpenid（openid 终身不变，
        //    他重新注册后档案、ERP 客户绑定能自动接回去）。但如果前端仍按「有 linkedOpenid 就算已合并」
        //    把档案从手动列表隐藏，而这个人又已从 users 删掉、不在注册列表 ——
        //    这份档案就两个列表都看不见了。所以要把「被关联」和「关联对象还活着」分开。
        const openidSet = {};
        allUsers.forEach((u) => { if (u && u._openid) openidSet[u._openid] = 1; });
        list.forEach((c) => {
          c.linkedAlive = !!(c.linkedOpenid && openidSet[c.linkedOpenid]);
          // 账号已注销、档案仍占着这个 openid：留在手动列表可继续操作，
          // 他重新注册后自动恢复「已合并」与 ERP 绑定。
          c.linkedMissing = !!(c.linkedOpenid && !c.linkedAlive);
        });
        // 「是否已绑定 ERP」两边必须同口径：档案自身绑了，或它关联的注册用户在
        // ERP 对接里配过映射，都算已绑定。否则会出现「一边说绑了一边说没绑」。
        // （erpMaps 已在上方与档案、用户并发拉取完毕，这里不再单独 await）
        // 「已注册未建档」的用户：在 users 里注册过、但还没被任何客户档案关联。
        // 合并授权到客户管理后，这类用户单列为「孤儿」，供管理员建档并关联、或授予价目权限。
        // ⚠️ 这里必须纳入「全部注册用户」，不能只收已授权的：
        //    否则普通访客（role=visitor 无价目权限）、老数据缺 role 字段的用户会被整页漏掉，
        //    「已注册未授权」分栏也永远为空——这正是「客户管理里看不到一部分用户」的根因。
        // 排除管理员自己（操作员不是客户），避免列表里出现「建议给自己建档」。
        // 注册用户全集（排除管理员自己）：**含已被合并的**。
        // 原来的实现把已关联用户排除在外，只从「档案上的 linkedUser」反推 —— 那条链一断，
        // 用户就从两个列表里同时消失（表现为「部分注册用户在管理员页面找不到」）。
        // 现在以 users 集合为准，合并状态只是它身上的一个标记。
        // ⚠️ 不再要求 u._openid 存在：早期数据里有少量 users 文档是云端 add 出来的、
        //    没带 _openid（云函数写入不会自动补），这类用户原来被静默丢掉、整页看不见。
        //    现在照样列出来并打上 noOpenid 标记，管理员能看到「这人有记录但数据不全」，
        //    让他重新登录小程序即可重建（openid 由小程序端写入）。
        // v1.6.60：超管公司的内部员工（含刚被取消平台管理员的人）不展示历史 pending 认证申请
        const internalSuper = await internalStaffSet();
        // v1.6.60：平台管理员公司（平台管理员为创始人的 createdBy:'user' 公司）内部员工
        // 的历史 pending 认证同样按内部账号处理（取消平台管理员后不再冒出来）。
        // v1.6.60 补：曾为平台管理员者（everPlatformAdmin）的 pending 认证、以及平台管理员本人
        // 创建的 createdBy:'user' 公司内部成员，也不展示 pending 认证（与 pendingCounts 角标同口径）。
        try {
          const ever2 = await db.collection('users').where({ everPlatformAdmin: true }).field({ _openid: true, openid: true }).limit(200).get();
          (ever2.data || []).forEach(function (u) { const o = u && (u._openid || u.openid); if (o) internalSuper[o] = 1; });
          const padv = await db.collection('users').where({ role: 'admin' }).field({ _openid: true, openid: true }).limit(50).get();
          const owners = [];
          (padv.data || []).forEach(function (u) {
            if (!u) return;
            const o = u._openid || u.openid;
            if (o && !internalSuper[o]) owners.push(o);
          });
          if (owners.length) {
            const co2 = await db.collection('customers').where({ createdBy: 'user' })
              .field({ ownerOpenid: true, linkedOpenid: true, admins: true, members: true }).limit(100).get();
            (co2.data || []).forEach(function (c) {
              if (!c || owners.indexOf(c.ownerOpenid) < 0) return;
              [c.ownerOpenid, c.linkedOpenid].concat(Array.isArray(c.admins) ? c.admins : [], Array.isArray(c.members) ? c.members : [])
                .forEach(function (o) { if (o) internalSuper[o] = 1; });
            });
          }
        } catch (e) {}
        const orphanUsers = allUsers.filter((u) => u && u._id && u.role !== 'admin')
          .map((u) => {
            const pa = u.pricesAuthorized || {};
            const om = u._openid ? erpMaps[u._openid] : null;
            const a = u._openid ? (custByLinked[u._openid] || null) : null;   // 被合并到的那份手动档案（没有就是未合并）
            // ERP 状态两边都认：用户自己在 ERP 对接配的映射，或手动档案上绑的 ERP 客户。
            const erpBound = !!(om && erpBoundOf(om)) || !!(a && erpBoundOf(a));
            return {
              openid: u._openid || '',
              noOpenid: !u._openid,
              docId: u._id || '',
              company: u.company || '',
              name: u.realName || u.name || '',
              nick: (u.userInfo && u.userInfo.nickName) || '',
              phone: u.phone || '',
              role: u.role || 'visitor',
              companyRole: companyRoles[u._openid] || 'member',
              // v1.5.154：本人所属「我的公司」档案名（没有为空），前端公司卡按它归并创始人
              ownCompany: (u._openid && ownCompanyBy[u._openid]) || '',
              wholesale: !!pa.wholesale,
              dealerBrands: pa.dealerBrands || [],
              showStock: !!pa.showStock,   // 需求③：能否查看库存（注册客户授权弹层回显用）
              authorized: isAuthorizedUser(u),
              // 「已合并」：管理员手动建档的那份信息已并入该注册用户（手动列表里不再出现）
              merged: !!a,
              archiveId: a ? a._id : '',
              // 合并档案带过来的 ERP 客户（开单要用的 btypeid）
              erpBtypeid: (a && a.erpBtypeid) || (om && (om.btypeid || '')) || '',
              erpName: (a && a.erpName) || (om && om.erpName) || '',
              erpCode: (a && a.erpCode) || (om && om.erpCode) || '',
              // 经手人（业绩归属）：客户档案优先，其次用户映射带过来的
              erpEtypeid: (a && a.erpEtypeid) || (om && (om.erpEtypeid || '')) || '',
              erpEtypeName: (a && a.erpEtypeName) || (om && om.erpEtypeName) || '',
              erpBound: erpBound,
              // 手动档案转成过来的备注（需求：手动新增的信息转成注册客户备注）
              remarks: u.remarks || '',
              // 员工个人备注（与公司/档案无关，只挂在这位员工自己的 users 文档上）
              staffRemark: u.staffRemark || '',
              // 工程商认证申请（管理员在「待认证」区审核）。pending 才需要审核，
              // approved/rejected 历史也一并带回，前端可展示状态徽标。
              // v1.6.60：内部员工（超管公司的成员）的 pending 认证申请不展示。
              // 另外：取消平台管理员后（role 回到 visitor）的人，历史上若留过 pending 认证申请，
              // 读侧也不让它冒出来变成客户「待认证」—— 写侧 adminSetPerm 已结掉，这里兜底。
              certApply: internalSuper[u._openid]
                ? null
                : (u.certApply && u.certApply.status === 'pending' && u.everPlatformAdmin
                  ? null
                  : (u.certApply || null))
            };
          });
        list.forEach((c) => {
          const self = erpBoundOf(c);
          const m = c.linkedOpenid ? erpMaps[c.linkedOpenid] : null;
          const viaUser = !!m && erpBoundOf(m);
          c.erpBound = self || viaUser;
          c.erpFrom = self ? '' : (viaUser ? '用户映射' : '');
          // 显示用的 ERP 客户名：自身优先，其次用户映射带过来的
          c.erpShowName = self ? (c.erpName || c.erpCode || c.erpBtypeid || '')
            : (viaUser ? (m.erpName || m.erpCode || m.btypeid || '') : '');
          // 手动档案自身的授权（未注册也能预设价目），与注册用户的 role 是两套，别混用
          const pr = c.perm || null;
          c.authorized = !!(pr && (pr.role === 'wholesaler' || pr.role === 'dealer' || pr.role === 'admin' ||
            !!pr.wholesale || ((pr.dealerBrands || []).length > 0)));
        });
        // 诊断：注册用户「库里有多少 / 拉到多少 / 列出多少 / 谁被排除了、为什么」。
        // ⚠️ 光给数字没用：管理员看到「共 8 个只列出 6 个」只会更懵。必须同时给出
        //    被排除者的名字与原因 —— 绝大多数情况那 2 个是 role=admin 的管理员账号
        //    （操作员不是客户，本来就不该进客户列表），而不是「数据丢了」。
        let usersTotal = -1;
        try { usersTotal = (await db.collection('users').count()).total; } catch (e) {}
        const nameOf = function (u) {
          return (u.company || (u.userInfo && u.userInfo.nickName) || u.realName || u.name || u.phone || '（未填资料）');
        };
        const excluded = [];
        allUsers.forEach(function (u) {
          if (!u || !u._id) return;
          if (u.role === 'admin') {
            // v1.6.11：超管与原管理员标记一并带出（管理员分栏展示超管、可撤销超管）
            excluded.push({ openid: u._openid || '', name: nameOf(u), phone: u.phone || '', reason: 'admin', role: 'admin', isSuper: u.isSuper === true });
          } else if (!u._openid) {
            excluded.push({ openid: '', name: nameOf(u), phone: u.phone || '', reason: 'noOpenid', role: u.role || 'visitor' });
          }
        });
        return {
          success: true, list: list, orphanUsers: orphanUsers, users: orphanUsers,
          diag: {
            usersTotal: usersTotal, usersFetched: allUsers.length, usersShown: orphanUsers.length,
            excluded: excluded, kw: kw
          }
        };
      }

      // 员工个人备注（v1.5.119）：挂在 users.staffRemark 上，只属于这位员工，
      // 与公司档案的 note / archive remarks 完全分开 —— 合并/取消合并都不会动它。
      case 'saveStaffRemark': {
        const openid = clean(ev.openid, 64);
        if (!openid) return { success: false, errMsg: 'openid 必填' };
        const remark = clean(ev.remark, 200);
        // 双主键并集：老数据只有业务字段 openid，只查 _openid 会 0 行（项目反复踩的坑）
        const [u1, u2] = await Promise.all([
          db.collection('users').where({ _openid: openid }).get(),
          db.collection('users').where({ openid: openid }).get()
        ]);
        const seen = {};
        const docs = [];
        (u1.data || []).concat(u2.data || []).forEach(function (u) {
          if (u && u._id && !seen[u._id]) { seen[u._id] = 1; docs.push(u); }
        });
        if (!docs.length) return { success: false, errMsg: '该员工账号不存在（可能已删除）' };
        let updated = 0;
        for (let i = 0; i < docs.length; i++) {
          try {
            await db.collection('users').doc(docs[i]._id).update({
              data: { staffRemark: remark, staffRemarkAt: db.serverDate() }
            });
            updated++;
          } catch (e) { /* 单条失败继续 */ }
        }
        return { success: updated > 0, updated: updated };
      }
      case 'deleteUser': {
        // 删除注册客户（users 文档）：他下次打开小程序会重新注册成新访客。
        // 🚨 硬规则：不能删自己、不能删管理员。
        //
        // 🚨 已合并的客户档案**保留 linkedOpenid，不再解绑**（v1.0.102 改）：
        //    微信 openid 对同一用户同一小程序终身不变，他重新注册后还是这个 openid。
        //    保留关联 = 档案、ERP 客户绑定、历史订单的客户名全部自动接回去，只需重新授权一次。
        //    而解绑会连着丢三样东西：档案退回手动列表、管理员订单列表里他的历史订单客户名变空、
        //    档案上的 ERP 客户不再属于他 → 被「未绑 ERP 不能开单」红线拦住。
        //    保留期间该档案靠 `linkedMissing` 标记继续留在手动列表里可见可操作，不会两边都消失。
        const openid = clean(ev.openid, 64);
        if (!openid) return { success: false, errMsg: 'openid 必填' };
        if (openid === OPENID) return { success: false, errMsg: '不能删除你自己（当前登录的管理员）' };
        const u = (await db.collection('users').where({ _openid: openid }).get()).data[0];
        if (!u) return { success: false, errMsg: '该用户记录不存在（可能已删除）' };
        if (u.role === 'admin') return { success: false, errMsg: '不能删除管理员账号' };
        // 只是统计，不动它：告诉管理员「有 N 份档案替他保留着，重新注册后会自动接回」
        let kept = 0;
        try {
          kept = ((await col.where({ linkedOpenid: openid }).get()).data || []).length;
        } catch (e) { /* 统计失败不阻断删除 */ }
        const rm = await db.collection('users').where({ _openid: openid }).remove();
        if (!(rm && rm.stats && rm.stats.removed)) {
          return { success: false, errMsg: '删除未生效（没有匹配到记录），请刷新后重试' };
        }
        return { success: true, removed: rm.stats.removed, archivesKept: kept };
      }
      case 'save': {
        // 新增 / 编辑。仅「公司名称」必填 —— 姓名已按需求改为选填（订单显示会回落公司名 / 备注名）
        const isEdit = !!ev.id;
        const company = clean(ev.company, 80);
        const name = clean(ev.name, 30);
        if (!isEdit && !company) return { success: false, errMsg: '公司名称必填' };
        // 🚨 2026-11-03 修复（审计 P0-9）：原来这里**无条件**把
        //      company / name / alias / phone / address / note 全写进 patch。
        //    而前端「授权」弹层只传 {id, company, name, permRole…}，不传电话地址备注 ——
        //    clean(undefined) === ''，于是「给客户开一次价」= 把这个人的手机号、地址、备注一起抹掉。
        //    一个动作丢掉一条客户资料，而且不会报错、事后也看不出来是那次授权干的。
        //    现在改为**显式传了才写**（与下面 ERP 字段的既有写法保持一致），
        //    没传的字段原样保留。要清空某个字段请显式传空串。
        const patch = { updatedAt: db.serverDate() };
        if (ev.company !== undefined) patch.company = company;
        if (ev.name !== undefined) patch.name = name;
        const PLAIN = { alias: 40, phone: 20, address: 200, note: 200 };
        Object.keys(PLAIN).forEach(function (k) {
          if (ev[k] !== undefined) patch[k] = clean(ev[k], PLAIN[k]);
        });
        // ⚠️ ERP 映射字段（erpBtypeid/erpName/erpCode）只在「显式传了」时才写进 patch：
        //    授权编辑只改权限、不传 ERP 字段，若无条件写会被 clean(undefined) 清零，
        //    表现为「已映射客户点授权进去后 ERP 映射变未映射」。解绑 ERP 由编辑表单显式传空串完成。
        const erpTouched = ev.erpBtypeid !== undefined || ev.erpName !== undefined || ev.erpCode !== undefined;
        // 经手人（业绩归属）也可以**单独改**：不动 ERP 绑定，只换业绩归属人。
        // 2026-10-14 需求：客户管理编辑客户时可填经手人 —— 同步经手人读不到的（ERP 里没设的），
        // 管理员手工补上。必须独立于 erpTouched，否则改个经手人还得把 ERP 绑定一起重选。
        const handlerTouched = !erpTouched && (ev.erpEtypeid !== undefined || ev.erpEtypeName !== undefined);
        // 经手人编号落库前对照职员表快照拦一次（手填错编号到开单才炸，太晚）
        if (erpTouched || handlerTouched) {
          const chk = await etypeCheckLocal(ev.erpEtypeid);
          if (!chk.ok) return { success: false, errMsg: chk.msg };
        }
        if (erpTouched) {
          patch.erpBtypeid = clean(ev.erpBtypeid, 60);
          patch.erpName = clean(ev.erpName, 80);
          patch.erpCode = clean(ev.erpCode, 60);
          // 经手人（业绩归属）跟着 ERP 客户一起写：
          // 绑定/换绑/解绑都是一次动作，单独留着旧经手人会变成
          // 「客户已换绑、开单却还把业绩算给上一个经手人」——比没有更糟。
          patch.erpEtypeid = clean(ev.erpEtypeid, 40);
          patch.erpEtypeName = clean(ev.erpEtypeName, 40);
        } else if (handlerTouched) {
          patch.erpEtypeid = clean(ev.erpEtypeid, 40);
          patch.erpEtypeName = clean(ev.erpEtypeName, 40);
        }
        // 手动档案也能预设价目权限（客户还没注册时先给好价，注册合并后自动落到用户身上）。
        // 只有显式传了 permRole 才写，避免普通保存把权限清掉。
        if (ev.permRole !== undefined) {
          patch.perm = {
            role: clean(ev.permRole, 20) || 'visitor',
            wholesale: !!ev.permWholesale,
            dealerBrands: Array.isArray(ev.permDealerBrands) ? ev.permDealerBrands : [],
            // 需求③：授权时可开关「查看库存」（有货/无货，绿/黄标识，只对有授权的用户显示）
            showStock: !!ev.showStock
          };
        } else if (ev.showStock !== undefined && ev.id) {
          // 单独改库存开关（不动其它授权项）：必须读旧 perm 合并整体写回，
          // patch.perm 是整体覆盖语义，直接 {showStock} 会把 role/wholesale 清掉。
          const old = (await col.doc(ev.id).get().catch(() => null));
          const prevPerm = (old && old.data && old.data.perm) || {};
          patch.perm = Object.assign({}, prevPerm, { showStock: !!ev.showStock });
        }
        if (ev.id) {
          const old = (await col.doc(ev.id).get().catch(() => null));
          const prev = (old && old.data) || {};
          const st = await col.doc(ev.id).update({ data: patch });
          // 🚨 stats.updated 是 **nModified**，不是 matched：值没变化时也返回 0。
          //    改造后 patch 只含「显式传了的字段」，管理员点保存但没改任何东西时
          //    nModified=0 —— 直接当「客户不存在」报错，会让人以为档案被删了。
          //    所以 0 必须回读一次确认文档还在，在就算成功。
          if (!(st.stats && st.stats.updated)) {
            const chk = await col.doc(ev.id).get().catch(() => null);
            if (!chk || !chk.data) return { success: false, errMsg: '客户不存在' };
          }
          // 保存后同步 ERP 对接那边的用户映射（两边状态互相关联）。
          // 仅当本次保存动了 ERP 字段才重算映射；否则保留原映射（授权编辑不动 ERP）。
          const merged = Object.assign({}, prev, patch);
          // 需求③：档案上改了「查看库存」开关且已关联注册用户 → 同步到 users（只动 showStock 键，
          // 绝不整对象覆盖，避免把 adminSetPerm 给的价目授权冲掉）。失败不阻断保存。
          if (ev.showStock !== undefined && merged.linkedOpenid) {
            try {
              // 🚨 双主键并集（_openid ∪ openid）：只有业务字段 openid 的老档案，
              //    where({_openid}) 查不到 → 开关看着保存了、用户端永远不生效。
              //    而且必须按 _id 逐条更新（where 批量 update 在本项目踩过「静默 0 行」）。
              const [u1, u2] = await Promise.all([
                db.collection('users').where({ _openid: merged.linkedOpenid }).get(),
                db.collection('users').where({ openid: merged.linkedOpenid }).get()
              ]);
              const seenU = {};
              const uDocs = [];
              (u1.data || []).concat(u2.data || []).forEach(function (u) {
                if (u && u._id && !seenU[u._id]) { seenU[u._id] = 1; uDocs.push(u); }
              });
              for (let i = 0; i < uDocs.length; i++) {
                // 每条按自己的旧值合并，只动 showStock 键 —— 绝不整对象覆盖
                const pa0 = Object.assign({}, uDocs[i].pricesAuthorized || {}, { showStock: !!ev.showStock });
                try {
                  await db.collection('users').doc(uDocs[i]._id).update({ data: { pricesAuthorized: pa0 } });
                } catch (e) { /* 单条失败继续 */ }
              }
            } catch (e) { /* 同步失败不阻断保存 */ }
          }
          let synced = 0;
          if (erpTouched) {
            const binding = erpBoundOf(patch);
            synced = binding
              ? await syncMapFromProfile(merged, true)
              : await syncMapFromProfile(prev, false);
            // 绑 ERP 时把全员权限对齐主账号（原来是「档案 perm / 默认工程商」，会跟管理员档不一致）
            if (binding && (merged.members || []).length > 1) await syncAllMembers(merged);
          } else if (handlerTouched) {
            // 单独改经手人：档案已绑 ERP 时把新经手人同步进用户映射 ——
            // 注册客户**自己下单**时读的是 erpCustomers 映射（代客单才读档案），
            // 只改档案不改映射 = 「管理端看着改了、他自己下的单业绩归属没变」。
            // 注意与 erpTouched 分支不同：这里**绝不解绑**（改经手人不能顺手把映射删了）。
            if (erpBoundOf(merged)) synced = await syncMapFromProfile(merged, true);
          }
          // 档案档位（permRole）变更：主账号与全员即时对齐。
          // 旧实现只把 perm 写进档案，已关联的用户端毫无反应 —— 管理员在客户管理里
          // 把这家公司设成经销商，主账号与员工看到的还是访客价，也是本次修的不一致之一。
          if (ev.permRole !== undefined) {
            try {
              const t0 = await ownerTierOf(merged);
              if (t0 && t0.from === 'perm') await writeOwnerTier(merged, t0);
              if ((merged.members || []).length > 1) await syncAllMembers(merged);
            } catch (e) { /* 对齐失败不阻断保存 */ }
          }
          // 已关联登录用户时，建档编辑也同步到登录客户备注
          if (merged.linkedOpenid) await applyArchiveRemarks(merged);
          return { success: true, id: ev.id, erpSynced: synced };
        }
        // 新增：查重（同公司同人不再建一份）
        const dup = await col.where({ company: company, name: name }).count();
        if ((dup.total || 0) > 0) return { success: false, errMsg: '已存在同公司同姓名的客户档案，请在列表中编辑' };
        const res = await col.add({ data: Object.assign({
          linkedOpenid: '', linkedAt: null, members: [], ownerOpenid: '',
          createdAt: db.serverDate()
        }, patch) });
        return { success: true, id: res._id };
      }
      // 批量上传客户（Excel 导入）。字段与校验跟「新增客户」完全一致：仅公司名称必填，姓名选填。
      // 🚨 只写档案基本信息，**不写 ERP 字段**：ERP 客户必须走「一键匹配 ERP 客户」或逐条绑定。
      //    凭表格里的名字硬写 erpName，会让 erpBoundOf 判定成「已绑定 ERP」——
      //    那是代客开单的红线（未绑定必须拦住，不能模糊搜索开错人），绝不能靠导入蒙对。
      case 'batchSave': {
        const items = Array.isArray(ev.items) ? ev.items : [];
        if (!items.length) return { success: false, errMsg: '没有要导入的客户' };
        // 单次上限 500：前端按 200/批自动分片提交，单批远小于此值；
        // 这里只作单云函数调用保护（避免单批过大吃满 30s 超时），不限制总条数。
        if (items.length > 500) return { success: false, errMsg: '单次最多导入 500 条，前端已自动分批，请稍候重试' };
        const mode = ev.mode === 'overwrite' ? 'overwrite' : 'add';

        let existing = [];
        for (let s = 0; s <= 10000; s += 100) {
          // 🚨 skip 分页必须带 orderBy：无排序时云开发不保证顺序，翻页会漏行（审计 P1-10）
          const r = await col.orderBy('_id', 'asc').skip(s).limit(100).get();
          existing = existing.concat(r.data || []);
          if ((r.data || []).length < 100) break;
        }
        // 查重键 = 公司 + 姓名（与「新增客户」的查重口径一致）
        const byKey = {};
        existing.forEach(function (c) { byKey[normCustKey(c.company) + '|' + normCustKey(c.name)] = c; });

        let added = 0, updated = 0, skipped = 0;
        const fails = [];

        // ⚠️ 第一遍：先做**文件内去重 + 校验**，再写库。
        //    原来是在并发写的同时往 byKey 里补，同一批（20 条并发）里的两条重复行会同时
        //    判定为「库里没有」→ 各插一条，同一个客户出现两份档案（已用 shim 复现）。
        const seen = {};
        const todo = [];
        // 有行带经手人列时先预热职员快照（一次读库，回调内纯内存判断——forEach 回调非 async）
        if (items.some(function (r) { return r && (r.erpEtypeid !== undefined || r.erpEtypeName !== undefined); })) {
          await etypeWarm();
        }
        items.forEach(function (it, i) {
          const lineNo = i + 2; // 表格里大致的行号（+2：标题行 + 表头行）
          const company = clean(it && it.company, 80);
          const name = clean(it && it.name, 30);
          if (!company) { fails.push('第 ' + lineNo + ' 行：公司名称必填'); return; }
          const key = normCustKey(company) + '|' + normCustKey(name);
          if (seen[key]) { skipped++; return; } // 文件内重复：只保留第一条
          seen[key] = 1;
          const rowPatch = {
            company: company,
            name: name,
            alias: clean(it.alias, 40),
            phone: clean(it.phone, 20),
            address: clean(it.address, 200),
            note: clean(it.note, 200),
            updatedAt: db.serverDate()
          };
          // 经手人（业绩归属）：**只有行里真的带了这两列才写**。
          // 🚨 老模板没有「经手人」列 ⇒ it.erpEtypeName/erpEtypeid 是 undefined ⇒ 不动库里的值 ——
          //    否则「覆盖模式」会把「同步经手人」刚回填的 221 家客户的业绩归属整批抹掉。
          if (it.erpEtypeName !== undefined || it.erpEtypeid !== undefined) {
            // 行级经手人校验（快照已在上面预热，这里纯内存查）
            const chk = etypeCheckSync(it.erpEtypeid);
            if (!chk.ok) { fails.push('第 ' + lineNo + ' 行：' + chk.msg); return; }
            rowPatch.erpEtypeName = clean(it.erpEtypeName, 40);
            rowPatch.erpEtypeid = clean(it.erpEtypeid, 40);
          }
          todo.push({
            lineNo: lineNo, key: key,
            patch: rowPatch
          });
        });

        // 第二遍：分批并发写（一次 20 条，300 条串行写会把 30s 超时吃满）
        const CHUNK = 20;
        for (let i = 0; i < todo.length; i += CHUNK) {
          const chunk = todo.slice(i, i + CHUNK);
          await Promise.all(chunk.map(async function (t) {
            const hit = byKey[t.key];
            if (hit) {
              if (mode !== 'overwrite') { skipped++; return; }
              const st = await col.doc(hit._id).update({ data: t.patch });
              if (st.stats && st.stats.updated) { updated++; Object.assign(hit, t.patch); }
              else fails.push('第 ' + t.lineNo + ' 行：更新失败（记录可能已被删除）');
              return;
            }
            try {
              const res = await col.add({
                data: Object.assign({ linkedOpenid: '', linkedAt: null, members: [], ownerOpenid: '', createdAt: db.serverDate() }, t.patch)
              });
              byKey[t.key] = Object.assign({ _id: res._id }, t.patch);
              added++;
            } catch (e) {
              fails.push('第 ' + t.lineNo + ' 行：' + String((e && e.message) || e));
            }
          }));
        }
        return { success: true, added: added, updated: updated, skipped: skipped, fails: fails };
      }

      case 'remove': {
        if (!ev.id) return { success: false, errMsg: '缺少客户 id' };
        const st = await col.doc(ev.id).remove();
        if (!(st.stats && st.stats.removed)) return { success: false, errMsg: '客户不存在' };
        return { success: true };
      }
      // 关联注册用户：把客户档案绑定到一个已注册小程序的 openid 上。
      // 🚨 v1.5.1 多成员语义修正（修复「同公司成员再次关联顶掉主账号权限」）：
      //   旧逻辑无条件把 linkedOpenid 改写成新成员，导致「同公司 B 关联后，档案主账号从
      //   A（高权限）翻成 B（低权限）」，代客开单 authSource 跟随 linkedOpenid → 整家公司代客
      //   单价掉档，表现就是「授权被顶掉」。
      //   现在：**仅在档案未绑主账号、或已绑的主账号用户已不存在（注销）时**，才让新成员上位
      //   为主账号；否则只把新成员并入 members，不再抢 linkedOpenid（多成员共享权限改由
      //   createOrder 聚合取最高，不再依赖谁是主账号）。换绑主账号的正确流程是「先 unbindUser 再 linkUser」。
      case 'linkUser': {
        if (!ev.id || !ev.openid) return { success: false, errMsg: '缺少客户 id 或用户 openid' };
        const target = (await col.doc(ev.id).get()).data;
        if (!target) return { success: false, errMsg: '客户不存在' };
        // 校验该 openid 确实是注册用户
        const u = (await db.collection('users').where({ _openid: ev.openid }).get()).data[0];
        if (!u) return { success: false, errMsg: '该用户未注册小程序' };

        const curLinked = target.linkedOpenid || '';
        // 当前主账号是否还活着（已注销用户的 openid 会一直占着字段，需允许新成员接管）
        const linkedAlive = curLinked ? !!(await db.collection('users').where({ _openid: curLinked }).get()).data[0] : false;
        const takePrimary = !curLinked || !linkedAlive;

        // 换绑保护：仅在会把新成员设为主账号时，清掉别的档案上占着的该 openid（避免一账号绑两份）
        if (takePrimary) {
          await col.where({ linkedOpenid: ev.openid, _id: _.neq(ev.id) }).update({ data: { linkedOpenid: '', linkedAt: null } });
        }

        const patch = { updatedAt: db.serverDate() };
        if (takePrimary) {
          patch.linkedOpenid = ev.openid;
          patch.linkedAt = db.serverDate();
        }
        const st = await col.doc(ev.id).update({ data: patch });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '关联失败（文档未更新）' };

        // 多成员：被关联用户纳入 members（已存在则不重复）；ownerOpenid 保留已有（通常是 A），不随新成员翻写
        try {
          const cur = (await col.doc(ev.id).get()).data || {};
          const ms = Array.isArray(cur.members) ? cur.members.slice() : [];
          if (ms.indexOf(ev.openid) < 0) ms.push(ev.openid);
          await col.doc(ev.id).update({
            data: { members: ms, ownerOpenid: cur.ownerOpenid || cur.linkedOpenid || ev.openid, updatedAt: db.serverDate() }
          });
        } catch (e) { /* members 同步失败不阻断关联 */ }

        // 关联即把建档信息转成登录客户备注（需求：手动新增的信息转成注册客户备注）
        const remarksSynced = await applyArchiveRemarks(target);
        // 合并 = 管理员认可该客户 → 必须已授权（需求：已合并的用户一定是已授权过的）
        const autoAuth = await ensureAuthorizedOnMerge(ev.openid, target);
        // 关联进的是「已有主账号的公司」→ 新成员权限同样对齐主账号。
        // 否则这条路径又会按「档案 perm / 默认工程商」给一遍，和加入公司时口径打架。
        const archOwner = (target && (target.ownerOpenid || target.linkedOpenid)) || '';
        if (archOwner && archOwner !== ev.openid) {
          try { await syncMemberToOwner(target, ev.openid); } catch (e) { /* 不阻断关联 */ }
        }
        // 🚨 合并时若档案已绑 ERP 客户，必须把该映射同步进 erpCustomers（按 openid 索引）：
        //    save 动作有同款同步，但只在「保存时 linkedOpenid 已非空」才写；
        //    若「先绑 ERP 到档案、再合并注册用户」，linkUser 这一步会漏掉，
        //    导致注册用户自己下的单在 pushOrder 里查不到 btypeid（erpCustomers 缺这条）→
        //    「已绑 ERP 仍无法开单 / 拉不到 ERP 公司名」。这里补上对称同步。
        let erpSynced = 0;
        if (erpBoundOf(target)) {
          erpSynced = await syncMapFromProfile(target, true);
        }
        return { success: true, remarksSynced: remarksSynced, autoAuth: autoAuth, erpSynced: erpSynced, tookPrimary: takePrimary };
      }
      // 存量数据回填（一次性维护动作，幂等可重复跑）：
      // 给没有 members / ownerOpenid 的老客户档案补字段，使多成员模型对历史数据生效。
      //   members   = 已有则保留，否则取 [linkedOpenid]（无 linkedOpenid 则为空数组）
      //   ownerOpenid = 已有则保留，否则取 linkedOpenid（无则为空串）
      // 补完后若档案已绑 ERP，重新同步每位成员的 erpCustomers 映射（幂等）。
      case 'migrateMembers': {
        let scanned = 0, fixed = 0, skipped = 0, errors = 0;
        const BATCH = 100;
        for (let skip = 0; ; skip += BATCH) {
          const r = await col.orderBy('createdAt', 'asc').orderBy('_id', 'asc').skip(skip).limit(BATCH).get();
          const docs = r.data || [];
          if (!docs.length) break;
          for (const c of docs) {
            scanned++;
            const hasMembers = Array.isArray(c.members) && c.members.length > 0;
            const hasOwner = !!c.ownerOpenid;
            if (hasMembers && hasOwner) { skipped++; continue; }
            const members = hasMembers ? c.members.filter(Boolean) : (c.linkedOpenid ? [c.linkedOpenid] : []);
            const ownerOpenid = hasOwner ? c.ownerOpenid : (c.linkedOpenid || '');
            try {
              await col.doc(c._id).update({ data: { members: members, ownerOpenid: ownerOpenid, updatedAt: db.serverDate() } });
              if (members.length && erpBoundOf(c)) {
                await syncMapFromProfile(Object.assign({}, c, { members: members, ownerOpenid: ownerOpenid }), true);
              }
              fixed++;
            } catch (e) { errors++; }
          }
          if (docs.length < BATCH) break;
        }
        return { success: true, scanned: scanned, fixed: fixed, skipped: skipped, errors: errors };
      }
      // 解除 ERP 绑定：档案清干净，同时把 ERP 对接里那条用户映射也删掉。
      // 只清一边的话，客户管理显示「未绑定」、ERP 对接还是「已映射」，状态又打架了。
      case 'unbindErp': {
        if (!ev.id) return { success: false, errMsg: '缺少客户 id' };
        const cur = (await col.doc(ev.id).get().catch(() => null));
        const c = cur && cur.data;
        if (!c) return { success: false, errMsg: '客户不存在' };
        const st = await col.doc(ev.id).update({
          data: {
            erpBtypeid: '', erpName: '', erpCode: '',
            // 经手人也一起清：解绑客户却留着经手人，等于「业绩还算给那个客户的业务员」
            erpEtypeid: '', erpEtypeName: '',
            updatedAt: db.serverDate()
          }
        });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '客户不存在' };
        const synced = await syncMapFromProfile(c, false);
        return { success: true, erpSynced: synced };
      }
      // 取消合并（v1.5.120 修正口径）：只解除「管理员手动新建的客户档案关系 + 对应 ERP 映射」，
      // 与员工自己在「我的公司」建的公司档案无关：
      //   · 目标若是员工自己的公司档案（createdBy:'user' / 有 admins）→ 拒绝，绝不改动；
      //   · 手动档案：从 linkedOpenid / members / ownerOpenid 里摘掉该员工（传 openid 只摘指定员工，
      //     不传则摘掉档案上全部已合并员工）；还有剩余成员时把主账号交给剩余第一位；
      //   · 取消 ERP 映射：只处理 erpCustomers 里与该手动档案 ERP 对应的那条映射；
      //     若员工另有自己的公司档案且也绑了 ERP，改为按他自己的公司档案恢复映射；
      //   · 注册用户 remarks：若员工仍有自己的公司档案 → 按自己的公司档案重算备注；
      //     否则仅当备注是这份手动档案写的（「建档客户：<档案公司>」开头）才清空。
      case 'unbindUser': {
        if (!ev.id) return { success: false, errMsg: '缺少客户 id' };
        const cur = (await col.doc(ev.id).get().catch(() => null));
        const c = cur && cur.data;
        if (!c) return { success: false, errMsg: '客户不存在' };
        if (isOwnCompanyArchive(c)) {
          return { success: false, errMsg: '这是员工自己的公司档案，取消合并不会改动它' };
        }
        const only = clean(ev.openid, 64);
        const linked = [];
        const push = (o) => { if (o && linked.indexOf(o) < 0) linked.push(o); };
        push(c.linkedOpenid);
        (Array.isArray(c.members) ? c.members : []).forEach(push);
        const targets = only ? linked.filter((o) => o === only) : linked;
        if (!targets.length) {
          // 幂等：已经没有合并关系（档案本来就在手动列表）
          return { success: true, unlinked: 0, remarksCleared: 0, erpCleared: 0 };
        }
        const remaining = linked.filter((o) => targets.indexOf(o) < 0);
        const primaryCleared = targets.indexOf(c.linkedOpenid) >= 0;
        const patch = { members: remaining, updatedAt: db.serverDate() };
        if (primaryCleared) {
          patch.linkedOpenid = remaining[0] || '';
          patch.linkedAt = remaining[0] ? (c.linkedAt || db.serverDate()) : null;
        }
        // ownerOpenid 在手动档案上只是合并主账号的镜像：解绑后必须一起摘掉，
        // 否则 findMyCompany 仍会按 ownerOpenid 把这份手动档案认成该员工的「我的公司」。
        if (targets.indexOf(c.ownerOpenid) >= 0) patch.ownerOpenid = remaining[0] || '';
        const st = await col.doc(ev.id).update({ data: patch });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '客户不存在' };

        let remarksCleared = 0, erpCleared = 0;
        const archPrefix = '建档客户：' + (c.company || '');
        for (let i = 0; i < targets.length; i++) {
          const openid = targets[i];
          // v1.6.60：ERP 映射只在两种归属里存在：
          //   ① 公司档案（createdBy:'user'，创始人维护的「我的公司」）—— 映射由公司档案带给公司全体成员；
          //   ② 手动建档档案合并时临时写给该用户的那一条。
          // 取消合并 = 解除 ②：卡片 / ERP 对接里那条映射必须随之消失；
          // 只有 ①（员工本身所在公司档案确实绑了 ERP，由创始人身份带给公司）才按公司档案重新同步保留。
          let ownDoc = null;
          let ownRole = '';
          try {
            // v1.6.60：映射由公司创始人身份带给公司 —— 先找本人自建的公司档案（创始人），
            // 再找本公司普通成员的公司档案；手动建档不带 createdBy:'user'，永远不会进来。
            const own1 = await col.where({ createdBy: 'user', ownerOpenid: openid }).limit(1).get();
            ownDoc = (own1.data || [])[0] || null;
            if (ownDoc) ownRole = 'founder';
            if (!ownDoc) {
              const own2 = await col.where({ createdBy: 'user', members: openid }).limit(1).get();
              ownDoc = (own2.data || [])[0] || null;
              if (ownDoc) ownRole = 'member';
            }
          } catch (e) { ownDoc = null; }

          try {
            if (ownRole === 'founder') {
              // 本人是创始人公司档案的 owner：映射归公司档案带，按档案重算（绑了 → 写；没绑 → 清）
              await syncMapFromProfile(ownDoc, erpBoundOf(ownDoc));
            } else {
              // 普通成员 / 公司管理员 / 不属于任何自建公司：取消合并 = 摘掉手动档案经手的那条映射。
              // 注意：即使员工公司另有成员、也不能保留这条映射（必须由创始人身份带）。
              const removed = await clearMemberErpMap(openid, c);
              erpCleared += removed;
              if (ownDoc && erpBoundOf(ownDoc)) {
                // 该成员仍在某家创始人公司的真实成员名单里 → 按创始人公司档案重新同步（不是本手动档案的映射）
                await syncMapFromProfile(ownDoc, true);
              }
            }
          } catch (e) { /* 映射清理失败不阻断解绑 */ }

          // 注册用户备注
          try {
            if (ownDoc) {
              await applyArchiveRemarks(Object.assign({}, ownDoc, { linkedOpenid: openid }));
              remarksCleared++;
            } else {
              const docs = await findUserDocs(openid);
              for (let j = 0; j < docs.length; j++) {
                const curRem = String(docs[j].remarks || '');
                if (curRem && curRem.indexOf(archPrefix) === 0) {
                  await db.collection('users').doc(docs[j]._id).update({
                    data: { remarks: '', archiveLinkedAt: null }
                  });
                  remarksCleared++;
                }
              }
            }
          } catch (e) { /* 单条失败不阻断 */ }
        }
        return { success: true, unlinked: targets.length, remarksCleared: remarksCleared, erpCleared: erpCleared };
      }
      // 单独设置经手人（业绩归属）。2026-10-14 需求：客户管理里可实时查看与更改经手人。
      // 入参：id（客户档案）或 openid（注册客户），二选一；erpEtypeid（职员编号，开单报文用）
      //       + erpEtypeName（姓名，卡片显示用）。两者都可空 = 清空（留空=开单不带经手人，合法）。
      // 🚨 只动 erpEtypeid/erpEtypeName 两列：绝不碰 erpBtypeid/erpName/linkedOpenid ——
      //    改业绩归属不能顺手把客户映射或合并关系动了。
      // 覆盖面（为什么两处都写）：
      //   · 客户档案（customers）＝ 代客开单读这里（resolveCustomerEtypeid 第 2 级）
      //   · erpCustomers 映射 ＝ 注册客户**自己下单**读这里（第 3 级，只限普通单）
      //   只改一处 = 「管理端看着改了、实际开单归属没变」。
      case 'saveHandler': {
        const etypeid = clean(ev.erpEtypeid, 40);
        const etypeName = clean(ev.erpEtypeName, 40);
        // 落库前对照职员表快照拦一次
        const hchk = await etypeCheckLocal(etypeid);
        if (!hchk.ok) return { success: false, errMsg: hchk.msg };
        let arch = null;
        if (ev.id) {
          arch = (await col.doc(ev.id).get().catch(() => null));
          arch = arch && arch.data;
          if (!arch) return { success: false, errMsg: '客户不存在' };
        } else if (ev.openid) {
          const r = await col.where({ linkedOpenid: ev.openid }).get();
          arch = (r.data || [])[0] || null;
        } else {
          return { success: false, errMsg: '缺少客户 id 或 openid' };
        }
        let updatedArchive = 0;
        if (arch) {
          const st = await col.doc(arch._id).update({
            data: { erpEtypeid: etypeid, erpEtypeName: etypeName, updatedAt: db.serverDate() }
          });
          // 🚨 doc().update() 对不存在文档是**静默 0 行**：0 行时回退 set（读→合并→覆盖）
          if (st.stats && st.stats.updated) {
            updatedArchive = 1;
          } else {
            const next = Object.assign({}, arch, { erpEtypeid: etypeid, erpEtypeName: etypeName, updatedAt: db.serverDate() });
            delete next._id;
            await col.doc(arch._id).set({ data: next });
            updatedArchive = 1;
          }
        }
        // 同步用户映射（只改经手人两列，映射不存在就跳过 —— 绝不凭空造一条无 btypeid 的映射）
        let updatedMap = 0;
        const openid = ev.openid || (arch && arch.linkedOpenid) || '';
        if (openid) {
          try {
            await ensureCollection('erpCustomers');
            const st2 = await db.collection('erpCustomers').where({ _openid: openid }).update({
              data: { erpEtypeid: etypeid, erpEtypeName: etypeName, updatedAt: db.serverDate() }
            });
            updatedMap = (st2.stats && st2.stats.updated) || 0;
          } catch (e) { /* 映射集合不可用时档案侧已保存，不阻断 */ }
        }
        if (!updatedArchive && !updatedMap) {
          return { success: false, errMsg: '该客户没有档案也没有 ERP 映射，无处保存经手人。请先建档或绑定 ERP。' };
        }
        return { success: true, updatedArchive: updatedArchive, updatedMap: updatedMap };
      }
      default:
        return { success: false, errMsg: '未知 action：' + (ev.action || '(空)') };
    }
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e) };
  }
};
