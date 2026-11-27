// cloudfunctions/applyPriceAuth/index.js
// 工程商认证申请：公司名称 / 姓名 / 联系电话。
//
// 🚨 2026-11-03 新增前置闸门：**未注册（未走微信手机号登录）不允许提交认证**。
//    认证资料唯一的联系方式是用户手填的手机号，未注册账号没有任何已验证身份，
//    等于谁都能替别人报名；审核通过后还要往该号放成本价，必须先确认号码归属。
//    实现：主键并集（_openid ∪ openid）查 users → registered===true 或 有 11 位手机号 才算已注册。
//    前端同时拦入口与页面，但**云端才是最后一道门**（弹窗跳转 / 分享链接都能直达本页）。
//
// 记录落两处：
//   ① users 档案（company / realName / phone + certApply 审计对象）—— **主写入、必须成功**。
//      users 集合必然存在（login 建档就在用它），管理员在「客户管理」即可看到认证资料，
//      这条路径保证「用户点了提交就一定留得下东西」。
//   ② priceAuth 集合 —— 历史审计表（兼容保留），**尽力而为，失败不影响提交结果**。
//
// 🚨 2026-10-13 修复（工程商提交认证失败 → 前端只显示「云函数执行出错（云端代码运行异常）」）：
//    旧版把 priceAuth 当唯一且必需的写入，并且写前无条件调 db.createCollection('priceAuth')。
//    该调用一旦抛错（集合已存在 / 建表被拒 / 权限不足），而错误文案又不匹配 /already exist|已存在/，
//    就会被原样重新抛出 → 整个云函数抛错 → 调用方拿到 -504001，前端只能给一句「云端代码运行异常」，
//    用户与我们都无法自查。现在：
//      · 建表前先廉价探活（count），已存在就根本不调 createCollection；
//      · 建表错误一律容忍，交由后续写入给出真实结论；
//      · 主写入改到必然存在的 users，并对写入做**回读校验**（返回成功 ≠ 落库）；
//      · 任何异常都收敛成 { success:false, errMsg:'中文原因' }，绝不把裸异常抛给调用方。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function msgOf(e) {
  return String((e && (e.errMsg || e.message)) || e || '');
}

// 集合兜底：先廉价探活，不存在才尝试建表。全程不抛异常，只回 { ok, err }。
async function ensureCollection(name) {
  try {
    await db.collection(name).count();
    return { ok: true, existed: true };            // 已存在 → 绝不调用 createCollection
  } catch (e) {
    const m = msgOf(e);
    // 只有「集合不存在」才需要建表；其它错误（权限等）也继续往下试一次，由建表结果说话
    if (!/not exist|不存在|-502005/i.test(m)) { /* 继续尝试建表 */ }
  }
  try {
    await db.createCollection(name);
    return { ok: true, created: true };
  } catch (e) {
    const m = msgOf(e);
    if (/exist|已存在/i.test(m)) return { ok: true, existed: true };  // 竞态下被别处建好，视为成功
    return { ok: false, err: m };
  }
}

exports.main = async (event) => {
  try {
    const { OPENID } = cloud.getWXContext();
    if (!OPENID) return { success: false, errMsg: '未获取到登录态，请退出小程序重进后再试' };

    const ev = event || {};
    const company = String(ev.company || '').trim();
    const name = String(ev.name || '').trim();
    const phone = String(ev.phone || '').trim();
    const remark = String(ev.remark || '').trim();
    if (!company || !name || !phone) return { success: false, errMsg: '公司/姓名/电话必填' };

//    // appliedAt 用毫秒时间戳而非 db.serverDate()：这个对象要整体 _.set 进 users，
//    // 嵌套 serverDate 命令在部分 SDK 版本下不可靠，时间戳最稳。
    const certApply = { company: company, name: name, phone: phone, remark: remark, status: 'pending', appliedAt: Date.now() };

    // ── ⓪ 前置闸门：未注册不允许认证 ────────────────────────────────────
    // 「注册」在本项目的口径 = 微信手机号登录成功（users.registered=true 且落 phone）。
    // 为什么要拦：认证资料里唯一的联系方式就是用户手填的手机号，未注册账号无任何
    // 已验证身份，等于谁都能替别人报个名；审核通过后还要往这个号上放成本价，必须
    // 先确认「这个手机号真的是他自己的」。
    // 🚨 只拦前端没用：首页弹窗的跳转目标、分享链接都能直达本页，云函数是最后一道门。
    // 🚨 判据必须是「主键并集」：新档案用 _openid（云函数写），老档案用业务字段 openid
    //    （早期脚本写）。只查 _openid 会把老客户当未注册，出现「以前能认证、现在被拒」。
    const col = db.collection('users');
    const pickDocs = function (rs) {
      const out = [];
      rs.forEach(function (r) { (r && r.data ? r.data : []).forEach(function (d) { if (d) out.push(d); }); });
      // 同一份档案可能两套主键都能查到，按 _id 去重
      const seen = {};
      return out.filter(function (d) {
        const k = d._id || (d._openid || d.openid);
        if (!k || seen[k]) return false;
        seen[k] = 1;
        return true;
      });
    };
    const found = await Promise.all([
      col.where({ _openid: OPENID }).limit(5).get().catch(function () { return { data: [] }; }),
      col.where({ openid: OPENID }).limit(5).get().catch(function () { return { data: [] }; })
    ]);
    const docs = pickDocs(found);

    const isReg = function (d) {
      if (!d) return false;
      if (d.registered === true) return true;
      // 老档案无 registered 字段，但有 11 位手机号 = 走过手机号授权（与前端 isRegistered 同口径）
      return /^1\d{10}$/.test(String(d.phone || ''));
    };
    // 角色取权重最高的一条（与 login 一致）：同一 openid 名下可能存在多条档案
    const RANK = { admin: 4, dealer: 3, wholesaler: 2, visitor: 1 };
    let doc = null;
    docs.forEach(function (d) {
      if (isReg(d) && (!doc || (RANK[d.role] || 0) > (RANK[doc.role] || 0))) doc = d;
    });
    if (!doc) {
      return {
        success: false,
        needRegister: true,
        errMsg: '申请工程商认证前，请先完成注册（微信手机号登录）。注册只需 10 秒，在「我的」页点「微信快捷登录」即可。'
      };
    }

    // ── ① 主写入：users 档案（必须成功）──────────────────────────────────
    // 🚨 这里不再有「查不到档案就 add 一条 visitor」的分支：上面那道闸已经保证
    //    能走到这里的账号一定有已注册档案。旧分支等于「未注册用户提交认证即自动建档」，
    //    正是绕过注册门槛的那条后门，已删除。
    const r = await col.doc(doc._id).update({
      data: {
        company: _.set(company),
        realName: _.set(name),
        phone: _.set(phone),
        certApply: _.set(certApply),   // 整字段替换，避免旧值为 null 时的点号展开报错
        updatedAt: db.serverDate()
      }
    }).catch((e) => ({ stats: {}, err: msgOf(e) }));
    if (!r || !r.stats || r.stats.updated === 0) {
      // update 对不存在的文档是静默 0 行：整条覆盖兜底（保留原字段）
      const next = Object.assign({}, doc, {
        company: company, realName: name, phone: phone,
        certApply: certApply, updatedAt: db.serverDate()
      });
      delete next._id;
      await col.doc(doc._id).set({ data: next }).catch(() => {});
    }

    // 回读校验：save 返回成功 ≠ 落库，必须回读确认。
    // 🚨 必须按 _id 精确回读，不能 where({_openid})：老档案主键是业务字段 openid，
    //    用 _openid 条件回读会读到空数组 → 每次提交都报「写入后回读不一致」。
    const back = await col.doc(doc._id).get().catch(function () { return { data: null }; });
    const d2 = (back && back.data) || {};
    const landed = String(d2.company || '') === company && String(d2.realName || '') === name;
    if (!landed) {
      return { success: false, errMsg: '认证资料保存失败（写入后回读不一致），请重试；若持续失败请把本页截图发给技术' };
    }

    // ── ② 审计写入：priceAuth（尽力而为，绝不影响提交结果）────────────────
    let audit = true;
    const notes = [];
    const ens = await ensureCollection('priceAuth');
    if (!ens.ok) {
      audit = false;
      notes.push('建表失败：' + ens.err);
    } else {
      try {
        await db.collection('priceAuth').add({
          data: Object.assign({ _openid: OPENID }, certApply, { createdAt: db.serverDate() })
        });
      } catch (e) {
        audit = false;
        notes.push(msgOf(e));
      }
    }

    // ── ③ 通知管理员（fire-and-forget，绝不阻断提交）────────────────────
    // applyPriceAuth 运行在用户自身 OPENID 下，本调用只做内部通知，不校验权限。
    // 用 Promise.race 加 1.5s 超时保护：超时不报、不 await，保证提交主链路 ≤3s 不被拖累。
    try {
      const certPush = { company: company, name: name, phone: phone, remark: remark, appliedAt: certApply.appliedAt };
      Promise.race([
        cloud.callFunction({ name: 'notifyAdmin', data: { action: 'pushCert', cert: certPush } }),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]).catch(() => {});
    } catch (e) { /* 通知失败绝不影响认证提交 */ }

    return { success: true, audit: audit, notes: notes };
  } catch (e) {
    // 兜底：任何未预期异常都收敛成中文原因，绝不把裸异常抛出去（否则前端只会显示「云端代码运行异常」）
    return { success: false, errMsg: '认证提交失败：' + msgOf(e) };
  }
};
