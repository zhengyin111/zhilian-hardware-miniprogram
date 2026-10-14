// cloudfunctions/customers/index.js
// 客户档案（管理员维护的 CRM 数据，与用户端 users 集合完全隔离）。
// 用途：管理员代客开单时选客户、带出地址与 ERP 客户对应关系；
//      客户注册小程序后，管理员可把档案与注册用户关联（linkedOpenid），
//      关联后代客开单按该用户的价目授权取价，ERP 走档案绑定的 btypeid。
// 结构：{ company, name, alias, phone, address, note, erpBtypeid, erpName, erpCode,
//         linkedOpenid, linkedAt, createdAt, updatedAt }
// alias = 备注名（管理员自己认人的叫法）：订单列表里**优先显示**它，没填才用「公司·姓名」。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function clean(s, n) { return String(s == null ? '' : s).trim().slice(0, n || 120); }

async function isAdminOpenid(openid) {
  const u = (await db.collection('users').where({ _openid: openid }).get()).data[0];
  return !!(u && u.role === 'admin');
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
        dealerBrands: role === 'dealer' ? (pr.dealerBrands || []) : []
      },
      updatedAt: db.serverDate()
    };
    const st = await db.collection('users').where({ _openid: openid }).update({ data: patch });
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
      const r = await db.collection('erpCustomers').skip(skip).limit(LIMIT).get();
      maps = maps.concat(r.data || []);
      if ((r.data || []).length < LIMIT) break;
    }
    maps.forEach((m) => { if (m._openid) out[m._openid] = m; });
  } catch (e) { /* erpCustomers 不存在时按「全都没映射」处理 */ }
  return out;
}

// 档案保存后，把 ERP 绑定状态同步到用户映射（ERP 对接那边）
async function syncMapFromProfile(c, bind) {
  const openid = (c && c.linkedOpenid) || '';
  if (!openid) return 0;
  try { await ensureCollection('erpCustomers'); } catch (e) {}
  try {
    const r = await db.collection('erpCustomers').where({ _openid: openid }).get();
    if (!bind) {
      if (!r.data || !r.data.length) return 0;
      // 只清「正是这条」的映射，别把管理员手工配给别人的映射删了
      const cur = r.data[0];
      const same = normCustKey(c.erpName) === normCustKey(cur.erpName) ||
        (c.erpBtypeid && cur.btypeid && c.erpBtypeid === cur.btypeid);
      if (!same) return 0;
      await db.collection('erpCustomers').doc(cur._id).remove();
      return 1;
    }
    const patch = {
      erpName: c.erpName || '',
      erpCode: c.erpCode || '',
      btypeid: c.erpBtypeid || '',
      // 经手人（业绩归属）跟客户绑定一起走：映射表里也要有，
      // 否则注册客户自己下单时（读 erpCustomers）会丢业绩归属。
      erpEtypeid: c.erpEtypeid || '',
      erpEtypeName: c.erpEtypeName || '',
      updatedAt: db.serverDate()
    };
    if (r.data && r.data.length) {
      await db.collection('erpCustomers').doc(r.data[0]._id).update({ data: patch });
    } else {
      await db.collection('erpCustomers').add({ data: Object.assign({ _openid: openid }, patch, { createdAt: db.serverDate() }) });
    }
    return 1;
  } catch (e) { return 0; }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  const admin = await isAdminOpenid(OPENID);
  if (!admin) return { success: false, errMsg: '无权限（仅管理员）' };
  const ev = event || {};
  const col = db.collection('customers');
  await ensureCollection('customers');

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
          role: true, pricesAuthorized: true, userInfo: true, remarks: true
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
              const r = await col.orderBy('createdAt', 'desc').skip(skip).limit(LIMIT).get();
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
              if (kw) {
                const rx = db.RegExp({ regexp: kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), options: 'i' });
                const r = await db.collection('users').where(_.or([
                  { company: rx }, { realName: rx }, { name: rx }, { phone: rx }, { 'userInfo.nickName': rx }
                ])).field(USER_FIELDS).limit(100).get();
                (r.data || []).forEach((u) => { if (u && u._id && !seen[u._id]) { seen[u._id] = 1; out.push(u); } });
              }
            } catch (e) {}
            return out;
          })(),
          loadErpMaps()
        ]);
        // 已合并的档案：linkedOpenid → 档案。注册客户列表靠它判断「已合并」并带出 ERP 客户。
        const custByLinked = {};
        list.forEach((c) => { if (c.linkedOpenid) custByLinked[c.linkedOpenid] = c; });
        const linkedIds = Object.keys(custByLinked);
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
        list.forEach((c) => { c.linkedUser = c.linkedOpenid ? (userMap[c.linkedOpenid] || null) : null; });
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
              wholesale: !!pa.wholesale,
              dealerBrands: pa.dealerBrands || [],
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
              remarks: u.remarks || ''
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
            excluded.push({ openid: u._openid || '', name: nameOf(u), phone: u.phone || '', reason: 'admin', role: 'admin' });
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
        const company = clean(ev.company, 80);
        const name = clean(ev.name, 30);
        if (!company) return { success: false, errMsg: '公司名称必填' };
        const patch = {
          company: company,
          name: name,
          alias: clean(ev.alias, 40),   // 备注名：订单列表显示客户时优先用它
          phone: clean(ev.phone, 20),
          address: clean(ev.address, 200),
          note: clean(ev.note, 200),
          updatedAt: db.serverDate()
        };
        // ⚠️ ERP 映射字段（erpBtypeid/erpName/erpCode）只在「显式传了」时才写进 patch：
        //    授权编辑只改权限、不传 ERP 字段，若无条件写会被 clean(undefined) 清零，
        //    表现为「已映射客户点授权进去后 ERP 映射变未映射」。解绑 ERP 由编辑表单显式传空串完成。
        const erpTouched = ev.erpBtypeid !== undefined || ev.erpName !== undefined || ev.erpCode !== undefined;
        if (erpTouched) {
          patch.erpBtypeid = clean(ev.erpBtypeid, 60);
          patch.erpName = clean(ev.erpName, 80);
          patch.erpCode = clean(ev.erpCode, 60);
          // 经手人（业绩归属）跟着 ERP 客户一起写：
          // 绑定/换绑/解绑都是一次动作，单独留着旧经手人会变成
          // 「客户已换绑、开单却还把业绩算给上一个经手人」——比没有更糟。
          patch.erpEtypeid = clean(ev.erpEtypeid, 40);
          patch.erpEtypeName = clean(ev.erpEtypeName, 40);
        }
        // 手动档案也能预设价目权限（客户还没注册时先给好价，注册合并后自动落到用户身上）。
        // 只有显式传了 permRole 才写，避免普通保存把权限清掉。
        if (ev.permRole !== undefined) {
          patch.perm = {
            role: clean(ev.permRole, 20) || 'visitor',
            wholesale: !!ev.permWholesale,
            dealerBrands: Array.isArray(ev.permDealerBrands) ? ev.permDealerBrands : []
          };
        }
        if (ev.id) {
          const old = (await col.doc(ev.id).get().catch(() => null));
          const prev = (old && old.data) || {};
          const st = await col.doc(ev.id).update({ data: patch });
          if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '客户不存在' };
          // 保存后同步 ERP 对接那边的用户映射（两边状态互相关联）。
          // 仅当本次保存动了 ERP 字段才重算映射；否则保留原映射（授权编辑不动 ERP）。
          const merged = Object.assign({}, prev, patch);
          let synced = 0;
          if (erpTouched) {
            synced = erpBoundOf(patch)
              ? await syncMapFromProfile(merged, true)
              : await syncMapFromProfile(prev, false);
          }
          // 已关联登录用户时，建档编辑也同步到登录客户备注
          if (merged.linkedOpenid) await applyArchiveRemarks(merged);
          return { success: true, id: ev.id, erpSynced: synced };
        }
        // 新增：查重（同公司同人不再建一份）
        const dup = await col.where({ company: company, name: name }).count();
        if ((dup.total || 0) > 0) return { success: false, errMsg: '已存在同公司同姓名的客户档案，请在列表中编辑' };
        const res = await col.add({ data: Object.assign({ linkedOpenid: '', linkedAt: null, createdAt: db.serverDate() }, patch) });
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
          const r = await col.skip(s).limit(100).get();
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
        items.forEach(function (it, i) {
          const lineNo = i + 2; // 表格里大致的行号（+2：标题行 + 表头行）
          const company = clean(it && it.company, 80);
          const name = clean(it && it.name, 30);
          if (!company) { fails.push('第 ' + lineNo + ' 行：公司名称必填'); return; }
          const key = normCustKey(company) + '|' + normCustKey(name);
          if (seen[key]) { skipped++; return; } // 文件内重复：只保留第一条
          seen[key] = 1;
          todo.push({
            lineNo: lineNo, key: key,
            patch: {
              company: company,
              name: name,
              alias: clean(it.alias, 40),
              phone: clean(it.phone, 20),
              address: clean(it.address, 200),
              note: clean(it.note, 200),
              updatedAt: db.serverDate()
            }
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
                data: Object.assign({ linkedOpenid: '', linkedAt: null, createdAt: db.serverDate() }, t.patch)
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
      // 一个注册用户同一时间只关联一份档案（换绑时先清别的档案上的该 openid）。
      case 'linkUser': {
        if (!ev.id || !ev.openid) return { success: false, errMsg: '缺少客户 id 或用户 openid' };
        const target = (await col.doc(ev.id).get()).data;
        if (!target) return { success: false, errMsg: '客户不存在' };
        // 校验该 openid 确实是注册用户
        const u = (await db.collection('users').where({ _openid: ev.openid }).get()).data[0];
        if (!u) return { success: false, errMsg: '该用户未注册小程序' };
        await col.where({ linkedOpenid: ev.openid, _id: _.neq(ev.id) }).update({ data: { linkedOpenid: '', linkedAt: null } });
        const st = await col.doc(ev.id).update({ data: { linkedOpenid: ev.openid, linkedAt: db.serverDate(), updatedAt: db.serverDate() } });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '关联失败（文档未更新）' };
        // 关联即把建档信息转成登录客户备注（需求：手动新增的信息转成注册客户备注）
        const remarksSynced = await applyArchiveRemarks(target);
        // 合并 = 管理员认可该客户 → 必须已授权（需求：已合并的用户一定是已授权过的）
        const autoAuth = await ensureAuthorizedOnMerge(ev.openid, target);
        // 🚨 合并时若档案已绑 ERP 客户，必须把该映射同步进 erpCustomers（按 openid 索引）：
        //    save 动作有同款同步，但只在「保存时 linkedOpenid 已非空」才写；
        //    若「先绑 ERP 到档案、再合并注册用户」，linkUser 这一步会漏掉，
        //    导致注册用户自己下的单在 pushOrder 里查不到 btypeid（erpCustomers 缺这条）→
        //    「已绑 ERP 仍无法开单 / 拉不到 ERP 公司名」。这里补上对称同步。
        let erpSynced = 0;
        if (erpBoundOf(target)) {
          erpSynced = await syncMapFromProfile(target, true);
        }
        return { success: true, remarksSynced: remarksSynced, autoAuth: autoAuth, erpSynced: erpSynced };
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
      case 'unbindUser': {
        if (!ev.id) return { success: false, errMsg: '缺少客户 id' };
        const cur = (await col.doc(ev.id).get().catch(() => null));
        const c = cur && cur.data;
        if (!c) return { success: false, errMsg: '客户不存在' };
        const openid = c.linkedOpenid || '';
        const st = await col.doc(ev.id).update({ data: { linkedOpenid: '', linkedAt: null, updatedAt: db.serverDate() } });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '客户不存在' };
        // 🚨 取消合并必须把「建档信息转成注册用户备注」的反向操作做了：
        //   合并时 applyArchiveRemarks 把「建档客户：… / ERP：… / 备注：…」写进了 users.remarks
        //   与 archiveLinkedAt；只清档案侧 linkedOpenid 会让注册用户备注里残留那段建档信息，
        //   表现为「取消合并后注册用户的备注没有清除」。这里一并清掉。
        let remarksCleared = 0;
        if (openid) {
          const r = await db.collection('users').where({ _openid: openid }).update({
            data: { remarks: '', archiveLinkedAt: null }
          });
          remarksCleared = (r.stats && r.stats.updated) || 0;
        }
        return { success: true, remarksCleared: remarksCleared };
      }
      default:
        return { success: false, errMsg: '未知 action：' + (ev.action || '(空)') };
    }
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e) };
  }
};
