// cloudfunctions/addresses/index.js
// v1.6.59 地址簿收归「我的公司」：公司共享一份地址簿（记录挂 companyId），
//   公司管理员（owner / admins）可增删改设默认；普通员工只读、只能选用（调用），
//   云端对所有写操作做硬门禁，不靠前端隐藏按钮。
//   未加入公司的个人用户仍沿用个人地址簿（按 _openid 隔离），最多 20 条。
// 结构：{ _openid, companyId?, name, phone, address, isDefault, useCount, createdAt, updatedAt }
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const MAX_ADDR = 20;

const NO_EDIT = '普通员工不能编辑公司地址，只能选用；请联系公司管理员维护';

function clean(s, n) { return String(s == null ? '' : s).trim().slice(0, n || 60); }

async function ensureCollection(name) {
  try { await db.createCollection(name); } catch (e) { /* 已存在 */ }
}

// 时间归一：云开发里 updatedAt 可能是 Date / {$date} / 时间戳 / 字符串，统一成毫秒数再比大小。
// 🚨 旧代码 `b.updatedAt.$date ? 0 : 0` 恒等于 0 —— 排序等于没排，常用地址会乱序。
function ts(d) {
  if (!d) return 0;
  if (d instanceof Date) return d.getTime();
  if (typeof d === 'number') return d;
  if (d.$date) return ts(d.$date);
  const t = Date.parse(d);
  return isNaN(t) ? 0 : t;
}

// 排序口径：默认地址置顶 → 用得多的在前（useCount）→ 最近用过的在前。
function sortList(list) {
  return (list || []).slice().sort(function (a, b) {
    if (!!b.isDefault !== !!a.isDefault) return b.isDefault ? 1 : -1;
    const cb = Number(b.useCount || 0);
    const ca = Number(a.useCount || 0);
    if (cb !== ca) return cb - ca;
    return ts(b.updatedAt) - ts(a.updatedAt);
  });
}

// 本人所在公司上下文：{ id, isAdmin }；未加入公司返回 null。
// 管理员 = ownerOpenid 命中或 admins 命中；普通员工 = members / linkedOpenid 命中。
// 扫描本地判定，避免数组字段查询在历史脏数据下漏人（与 getOrders 同口径）。
async function myCompanyCtx(openid) {
  if (!openid) return null;
  try {
    const r = await db.collection('customers').limit(100).get();
    const rows = r.data || [];
    const hit = rows.filter(function (c) {
      return !!c && (c.ownerOpenid === openid || c.linkedOpenid === openid
        || (Array.isArray(c.admins) && c.admins.indexOf(openid) >= 0)
        || (Array.isArray(c.members) && c.members.indexOf(openid) >= 0));
    });
    if (!hit.length) return null;
    const admin = hit.find(function (c) {
      return c.ownerOpenid === openid || (Array.isArray(c.admins) && c.admins.indexOf(openid) >= 0);
    });
    const c = admin || hit[0];
    return { id: c._id, isAdmin: !!admin };
  } catch (e) { return null; }
}

// 当前用户可操作的地址簿作用域：
//   公司内 → { where: { companyId }, canEdit: isAdmin, isCompany: true }
//   公司外 → { where: { _openid: OPENID }, canEdit: true, isCompany: false }
async function myScope(openid) {
  const ctx = await myCompanyCtx(openid);
  if (ctx) {
    return { where: { companyId: ctx.id }, canEdit: ctx.isAdmin, isCompany: true, companyId: ctx.id };
  }
  return { where: { _openid: openid }, canEdit: true, isCompany: false, companyId: '' };
}

// 新增一条地址到 owner 名下（add / addFor / remember 共用）
// scopeWhere 为空时按 { _openid: owner } 计数（个人簿 / 代客簿）；
// 传 { companyId } 时按公司池计数（公司地址簿共享）。
async function addAddr(col, owner, name, phone, address, extra, scopeWhere) {
  const where = scopeWhere || { _openid: owner };
  const cnt = await col.where(where).count();
  const total = cnt.total || 0;
  if (total >= MAX_ADDR) return { success: false, errMsg: '地址最多保存 ' + MAX_ADDR + ' 条，请先删除不用的' };
  // 第一条自动设默认；调用方显式传了 isDefault 就以调用方为准（但第一条仍强制默认，
  // 否则地址簿里一条默认都没有，下单页就没有默认地址可用）
  const isDefault = total === 0 || !!(extra && extra.isDefault);
  const data = Object.assign({
    _openid: owner, name: name, phone: phone, address: address,
    isDefault: isDefault, useCount: 0,
    createdAt: db.serverDate(), updatedAt: db.serverDate()
  }, extra || {}, { isDefault: isDefault });
  const res = await col.add({ data: data });
  return { success: true, id: res._id };
}

// 管理员判定：与 login 同口径（白名单命中 或 users.role === 'admin'）。
// 只有管理员才能代客读别人的地址簿（代客开单要用客户自己的收货地址）。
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
async function resolveIsAdmin(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  try {
    const u = await db.collection('users').where({ _openid: openid }).get();
    return !!(u.data[0] && u.data[0].role === 'admin');
  } catch (e) { return false; }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  const ev = event || {};
  const col = db.collection('addresses');
  await ensureCollection('addresses');

  try {
    switch (ev.action) {
      // 列表：公司共享池（公司成员）/ 个人簿（未加入公司）
      // 返回 canEdit 供前端隐藏编辑按钮；云端在写操作上再兜一层，前端改不动口径。
      case 'list': {
        const sc = await myScope(OPENID);
        const r = await col.where(sc.where).limit(MAX_ADDR).get();
        return {
          success: true, list: sortList(r.data || []),
          canEdit: sc.canEdit, isCompany: sc.isCompany, scope: sc.isCompany ? 'company' : 'personal'
        };
      }
      // 代客开单专用：管理员读**指定客户**的地址簿。
      // 🚨 越权红线：非管理员一律拒绝（地址含手机号，属于用户隐私数据）。
      // 用途：代客开单时默认地址要取「客户自己的地址」，不能拿管理员本人的地址去开客户的单。
      case 'listFor': {
        const target = String((ev.openid || '')).trim();
        if (!target) return { success: false, errMsg: '缺少客户 openid' };
        if (target === OPENID) {
          const r0 = await col.where({ _openid: OPENID }).limit(MAX_ADDR).get();
          return { success: true, list: sortList(r0.data || []) };
        }
        if (!(await resolveIsAdmin(OPENID))) {
          return { success: false, errMsg: '无权查看他人地址' };
        }
        const r = await col.where({ _openid: target }).limit(MAX_ADDR).get();
        return { success: true, list: sortList(r.data || []) };
      }
      // 新增（公司管理员 / 个人用户）：普通员工一律拒绝
      case 'add': {
        const sc = await myScope(OPENID);
        if (!sc.canEdit) return { success: false, errMsg: NO_EDIT };
        const name = clean(ev.name, 30);
        const phone = clean(ev.phone, 20);
        const address = clean(ev.address, 200);
        if (!name || !address) return { success: false, errMsg: '联系人和地址必填' };
        const wantDefault = !!ev.isDefault;
        if (wantDefault) await col.where(sc.where).update({ data: { isDefault: false } });
        const r = await addAddr(col, OPENID, name, phone, address, {
          isDefault: wantDefault, useCount: 0,
          companyId: sc.companyId || undefined
        }, sc.where);
        if (!r.success) return r;
        return { success: true, id: r.id };
      }
      // 代客新增：管理员把地址写进**客户名下**的地址簿（客户下次自己下单就能直接选到）。
      // 🚨 越权红线同 listFor：非管理员一律拒绝。
      case 'addFor': {
        const target = String(ev.openid || '').trim();
        if (!target) return { success: false, errMsg: '缺少客户 openid' };
        if (target !== OPENID && !(await resolveIsAdmin(OPENID))) {
          return { success: false, errMsg: '无权为他人新增地址' };
        }
        const name = clean(ev.name, 30);
        const phone = clean(ev.phone, 20);
        const address = clean(ev.address, 200);
        if (!name || !address) return { success: false, errMsg: '联系人和地址必填' };
        if (!!ev.isDefault) await col.where({ _openid: target }).update({ data: { isDefault: false } });
        const r = await addAddr(col, target, name, phone, address, {
          isDefault: !!ev.isDefault, useCount: 0
        });
        if (!r.success) return r;
        return { success: true, id: r.id };
      }
      // 下单后自动留存：用过的地址自动进地址簿（去重按 联系人+地址 完全匹配）。
      // 命中已有 → useCount+1 并刷新 updatedAt（越用越靠前 = 「常用地址」）；
      // 没命中 → 新增一条。代客开单时 openid 传客户，写进客户的地址簿。
      // 🚨 v1.6.59：公司内普通员工没有编辑权，自动留存也不得往公司池写新地址
      //    （否则等于绕过「无编辑权限」），静默跳过，不影响下单结果。
      case 'remember': {
        const target = String(ev.openid || '').trim();
        const sc = await myScope(OPENID);
        if (!target && sc.isCompany && !sc.canEdit) return { success: true, skipped: true };
        const address = clean(ev.address, 200);
        if (!address) return { success: false, errMsg: '地址为空，不留存' };
        const name = clean(ev.name, 30);
        const phone = clean(ev.phone, 20);
        let owner = OPENID;
        let where = sc.where;
        if (target && target !== OPENID) {
          if (!(await resolveIsAdmin(OPENID))) return { success: false, errMsg: '无权为他人留存地址' };
          owner = target;
          where = { _openid: owner };
        }
        const dup = await col.where(Object.assign({}, where, { address: address, name: name })).limit(1).get();
        if (dup.data && dup.data.length) {
          const it = dup.data[0];
          await col.doc(it._id).update({
            data: {
              phone: phone || it.phone || '',
              useCount: Number(it.useCount || 0) + 1,
              lastUsedAt: db.serverDate(), updatedAt: db.serverDate()
            }
          });
          return { success: true, dedup: true, id: it._id };
        }
        const r = await addAddr(col, owner, name, phone, address, Object.assign({
          isDefault: false, useCount: 1, lastUsedAt: db.serverDate(), from: 'order'
        }, sc.companyId && where === sc.where ? { companyId: sc.companyId } : {}), where);
        if (!r.success) return r; // 满了就不硬塞，下单本身不受影响
        return { success: true, id: r.id };
      }
      // 代客改地址：管理员改**指定客户**已有的地址簿条目（与 update 对称，作用于 target）。
      // 🚨 越权红线同 listFor：非管理员一律拒绝（地址含手机号，属用户隐私）。
      case 'updateFor': {
        const target = String(ev.openid || '').trim();
        if (!target) return { success: false, errMsg: '缺少客户 openid' };
        if (target !== OPENID && !(await resolveIsAdmin(OPENID))) {
          return { success: false, errMsg: '无权为他人修改地址' };
        }
        if (!ev.id) return { success: false, errMsg: '缺少地址 id' };
        const patch = { updatedAt: db.serverDate() };
        if (ev.name != null) patch.name = clean(ev.name, 30);
        if (ev.phone != null) patch.phone = clean(ev.phone, 20);
        if (ev.address != null) patch.address = clean(ev.address, 200);
        if (ev.isDefault != null) patch.isDefault = !!ev.isDefault;
        if (patch.isDefault) await col.where({ _openid: target }).update({ data: { isDefault: false } });
        const st = await col.where({ _id: ev.id, _openid: target }).update({ data: patch });
        const updated = st.stats && st.stats.updated;
        if (!updated) return { success: false, errMsg: '地址不存在或无权修改' };
        return { success: true };
      }
      // 代客删地址：管理员删除指定客户的地址簿条目（与 remove 对称）。
      case 'removeFor': {
        const target = String(ev.openid || '').trim();
        if (!target) return { success: false, errMsg: '缺少客户 openid' };
        if (target !== OPENID && !(await resolveIsAdmin(OPENID))) {
          return { success: false, errMsg: '无权为他人删除地址' };
        }
        if (!ev.id) return { success: false, errMsg: '缺少地址 id' };
        const st = await col.where({ _id: ev.id, _openid: target }).remove();
        const removed = st.stats && st.stats.removed;
        if (!removed) return { success: false, errMsg: '地址不存在或无权删除' };
        return { success: true };
      }
      // 代客设默认：管理员把指定客户的某条地址设为默认（清掉其他默认，与 setDefault 对称）。
      case 'setDefaultFor': {
        const target = String(ev.openid || '').trim();
        if (!target) return { success: false, errMsg: '缺少客户 openid' };
        if (target !== OPENID && !(await resolveIsAdmin(OPENID))) {
          return { success: false, errMsg: '无权为他人设置默认地址' };
        }
        if (!ev.id) return { success: false, errMsg: '缺少地址 id' };
        await col.where({ _openid: target }).update({ data: { isDefault: false } });
        const st = await col.where({ _id: ev.id, _openid: target }).update({ data: { isDefault: true, updatedAt: db.serverDate() } });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '地址不存在或无权操作' };
        return { success: true };
      }
      case 'update': {
        const sc = await myScope(OPENID);
        if (!sc.canEdit) return { success: false, errMsg: NO_EDIT };
        if (!ev.id) return { success: false, errMsg: '缺少地址 id' };
        const patch = { updatedAt: db.serverDate() };
        if (ev.name != null) patch.name = clean(ev.name, 30);
        if (ev.phone != null) patch.phone = clean(ev.phone, 20);
        if (ev.address != null) patch.address = clean(ev.address, 200);
        if (ev.isDefault != null) patch.isDefault = !!ev.isDefault;
        // 改成默认时先清掉同一本地址簿里的其他默认
        if (patch.isDefault) await col.where(sc.where).update({ data: { isDefault: false } });
        const st = await col.where(Object.assign({ _id: ev.id }, sc.where)).update({ data: patch });
        const updated = st.stats && st.stats.updated;
        if (!updated) return { success: false, errMsg: '地址不存在或无权修改' };
        return { success: true };
      }
      case 'remove': {
        const sc = await myScope(OPENID);
        if (!sc.canEdit) return { success: false, errMsg: NO_EDIT };
        if (!ev.id) return { success: false, errMsg: '缺少地址 id' };
        const st = await col.where(Object.assign({ _id: ev.id }, sc.where)).remove();
        const removed = st.stats && st.stats.removed;
        if (!removed) return { success: false, errMsg: '地址不存在或无权删除' };
        return { success: true };
      }
      case 'setDefault': {
        const sc = await myScope(OPENID);
        if (!sc.canEdit) return { success: false, errMsg: NO_EDIT };
        if (!ev.id) return { success: false, errMsg: '缺少地址 id' };
        await col.where(sc.where).update({ data: { isDefault: false } });
        const st = await col.where(Object.assign({ _id: ev.id }, sc.where)).update({ data: { isDefault: true, updatedAt: db.serverDate() } });
        if (!(st.stats && st.stats.updated)) return { success: false, errMsg: '地址不存在或无权操作' };
        return { success: true };
      }
      default:
        return { success: false, errMsg: '未知 action：' + (ev.action || '(空)') };
    }
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e) };
  }
};
