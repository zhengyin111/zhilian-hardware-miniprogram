// cloudfunctions/saveProfile/index.js
// 保存用户资料（微信头像 + 昵称 + 公司名 + 姓名），完成「注册」或资料编辑。
// 头像由前端先上传到云存储得到 fileID 后传入；昵称/公司名/姓名由前端控件获取（选填）。
//
// ⚠️ 关键：users 文档里 userInfo / company / realName 初始可能为 null / undefined。
// 若直接 update 一个嵌套对象，云开发 SDK 会自动展开成点号路径（如 userInfo.avatarUrl），
// 而 MongoDB 不允许在 null 上创建子字段，会报 -502001：
//   [FailedOperation] Cannot create field 'avatarUrl' in element {userInfo: null}
// 因此必须用 db.command.set() 做「整字段替换」，绕开点号展开。
//
// 🚨 2026-11-03 修（重要）：「只传一部分字段」的调用方会把其它字段清空。
//    典型受害者是「我的 → 隐藏经销商价格」开关：它只传 hideDealerPrice，
//    而这里无条件把 userInfo 整块写成 {avatarUrl:'', nickName:'新用户'}、company/realName 清空，
//    于是用户只是切了个开关，头像昵称和公司名就全没了 —— 表现像「登录态丢了，又要重新注册」。
//    现在：**本次没显式传的字段一律从原档案继承**，绝不清空。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const DEFAULT_NICK = '微信用户';
const LEGACY_DEFAULT_NICK = '新用户';   // 老默认值：不算真实昵称

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, msg: '未登录' };

  const ev = event || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(ev, k);
  const hasAvatar = has('avatarUrl');
  const hasNick = has('nickName');
  const hasCompany = has('company');
  const hasRealName = has('realName');
  const hideFlag = ev.hideDealerPrice;
  const hasHideFlag = typeof hideFlag === 'boolean';

  try {
    const col = db.collection('users');

    // 取并集（_openid ∪ 业务字段 openid）：历史档案两种写法都有，
    // 只按 _openid 查会漏掉老档案，改到的可能不是 login 实际返回的那条。
    const seen = {};
    const docs = [];
    const pushAll = (arr) => (arr || []).forEach((d) => {
      if (d && d._id && !seen[d._id]) { seen[d._id] = 1; docs.push(d); }
    });
    const [r1, r2] = await Promise.all([
      col.where({ _openid: OPENID }).get(),
      col.where({ openid: OPENID }).get()
    ]);
    pushAll(r1.data);
    pushAll(r2.data);

    // 主档案：优先「已经有 userInfo」的那条（避免把资料写到后来新建的空档案上）
    let doc = docs[0] || null;
    const withInfo = docs.filter((d) => d && d.userInfo)[0];
    if (withInfo) doc = withInfo;

    const prev = (doc && doc.userInfo) || {};
    const prevNick = String(prev.nickName || '').trim();
    const prevNickReal = prevNick === LEGACY_DEFAULT_NICK ? '' : prevNick;

    // 只覆盖「本次显式传来的字段」，其余从原档案继承。
    const avatarUrl = hasAvatar ? String(ev.avatarUrl || '') : String(prev.avatarUrl || '');
    const nickName = hasNick
      ? (String(ev.nickName || '').trim() || prevNickReal || DEFAULT_NICK)
      : (prevNickReal || DEFAULT_NICK);
    const company = hasCompany ? String(ev.company || '').trim() : String((doc && doc.company) || '');
    const realName = hasRealName ? String(ev.realName || '').trim() : String((doc && doc.realName) || '');
    const userInfo = { avatarUrl, nickName };

    if (!doc) {
      // 兜底：正常流程 login 已建档，这里防止极端情况下无记录导致 update 空转
      await col.add({
        data: {
          _openid: OPENID,
          openid: OPENID,
          role: 'visitor',
          pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
          userInfo,
          company,
          realName,
          hideDealerPrice: hasHideFlag ? hideFlag : false,
          registered: hasNick || hasAvatar,
          wxSynced: !!avatarUrl,
          createdAt: db.serverDate(),
          updatedAt: db.serverDate()
        }
      });
    } else {
      const updateData = {
        userInfo: _.set(userInfo),   // 整字段替换，避免 userInfo 为 null 时的点号展开报错
        company: _.set(company),
        realName: _.set(realName),
        wxSynced: _.set(!!avatarUrl),
        updatedAt: db.serverDate()
      };
      // 只有真的提交了头像/昵称才算「完成注册」；纯偏好保存不该改注册态。
      if (hasNick || hasAvatar) updateData.registered = true;
      if (hasHideFlag) updateData.hideDealerPrice = _.set(hideFlag);

      const r = await col.doc(doc._id).update({ data: updateData });
      // 🚨 doc().update() 对不存在的文档是**静默 0 行**（不报错）：0 行时整条覆盖兜底
      if (!r || !r.stats || r.stats.updated === 0) {
        const next = Object.assign({}, doc, {
          userInfo, company, realName,
          wxSynced: !!avatarUrl,
          updatedAt: db.serverDate()
        });
        if (hasNick || hasAvatar) next.registered = true;
        if (hasHideFlag) next.hideDealerPrice = hideFlag;
        delete next._id;
        await col.doc(doc._id).set({ data: next });
      }
    }

    // 🚨 回读校验：save 返回 ok ≠ 落库。历史上「填了姓名保存后又消失」就是这类问题。
    //    只校验**本次真的改了的字段** —— 没传的字段本来就不该变，拿它比对会误报失败。
    const back = await col.where({ _openid: OPENID }).get();
    const d2 = (back.data && back.data[0]) || (docs[0] || {});
    const u2 = d2.userInfo || {};
    if (hasNick && String(u2.nickName || '') !== nickName) {
      return { ok: false, msg: '昵称保存未生效，请重试' };
    }
    if (hasAvatar && String(u2.avatarUrl || '') !== avatarUrl) {
      return { ok: false, msg: '头像保存未生效，请重试' };
    }
    if (hasCompany && String(d2.company || '') !== company) {
      return { ok: false, msg: '公司名保存未生效，请重试' };
    }
    if (hasRealName && String(d2.realName || '') !== realName) {
      return { ok: false, msg: '姓名保存未生效，请重试' };
    }
    if (hasHideFlag && String(d2.hideDealerPrice || false) !== String(hideFlag)) {
      return { ok: false, msg: '隐藏偏好保存未生效，请重试' };
    }
    return { ok: true, userInfo, company, realName, wxSynced: !!avatarUrl };
  } catch (e) {
    return { ok: false, msg: '保存失败：' + (e.message || e) };
  }
};
