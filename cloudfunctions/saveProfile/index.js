// cloudfunctions/saveProfile/index.js
// 保存用户资料（微信头像 + 昵称 + 公司名 + 姓名），完成「注册」或资料编辑。
// 头像由前端先上传到云存储得到 fileID 后传入；昵称/公司名/姓名由前端控件获取（选填，空则留空）。
//
// ⚠️ 关键：users 文档里 userInfo / company / realName 初始可能为 null / undefined。
// 若直接 update 一个嵌套对象，云开发 SDK 会自动展开成点号路径（如 userInfo.avatarUrl），
// 而 MongoDB 不允许在 null 上创建子字段，会报 -502001：
//   [FailedOperation] Cannot create field 'avatarUrl' in element {userInfo: null}
// 因此必须用 db.command.set() 做「整字段替换」，绕开点号展开。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, msg: '未登录' };

  const avatarUrl = (event && event.avatarUrl) || '';
  const nickName = ((event && event.nickName) || '').trim() || '微信用户';
  const company = ((event && event.company) || '').trim();
  const realName = ((event && event.realName) || '').trim();
  const userInfo = { avatarUrl, nickName };

  try {
    const col = db.collection('users');
    const res = await col.where({ _openid: OPENID }).get();
    const doc = res.data && res.data[0];

    if (!doc) {
      // 兜底：正常流程 login 已建档，这里防止极端情况下无记录导致 update 空转
      await col.add({
        data: {
          _openid: OPENID,
          role: 'visitor',
          pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
          userInfo,
          company,
          realName,
          registered: true,
          wxSynced: !!avatarUrl, // 是否同步了微信头像（点过「使用微信头像」即视为已同步）
          createdAt: db.serverDate(),
          updatedAt: db.serverDate()
        }
      });
    } else {
      const r = await col.doc(doc._id).update({
        data: {
          userInfo: _.set(userInfo),   // 整字段替换，避免 userInfo 为 null 时的点号展开报错
          company: _.set(company),     // 整字段替换，避免 null 展开
          realName: _.set(realName),   // 整字段替换，避免 null 展开
          wxSynced: _.set(!!avatarUrl), // 有头像即视为已同步微信
          registered: true,
          updatedAt: db.serverDate()
        }
      });
      // 🚨 doc().update() 对不存在的文档是**静默 0 行**（不报错）：0 行时整条覆盖兜底
      if (!r || !r.stats || r.stats.updated === 0) {
        const next = Object.assign({}, doc, {
          _openid: OPENID, userInfo: userInfo, company: company, realName: realName,
          wxSynced: !!avatarUrl, registered: true, updatedAt: db.serverDate()
        });
        delete next._id;
        await col.doc(doc._id).set({ data: next });
      }
    }

    // 🚨 回读校验：save 返回 ok ≠ 落库。历史上「填了姓名保存后又消失」就是这类问题，
    //    这里写入后回读一次，不一致就直接报失败，绝不假报成功。
    const back = await col.where({ _openid: OPENID }).get();
    const d2 = (back.data && back.data[0]) || {};
    const u2 = d2.userInfo || {};
    if (String(d2.realName || '') !== realName ||
        String(d2.company || '') !== company ||
        String(u2.nickName || '') !== nickName) {
      return { ok: false, msg: '保存未生效（写入后回读不一致），请重试' };
    }
    return { ok: true, userInfo, company, realName, wxSynced: !!avatarUrl };
  } catch (e) {
    return { ok: false, msg: '保存失败：' + (e.message || e) };
  }
};
