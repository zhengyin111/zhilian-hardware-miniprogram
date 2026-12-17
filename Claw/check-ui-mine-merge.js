// Claw/check-ui-mine-merge.js —— 「我的」页四卡合并的回归守门（2026-12-17）
//
// 守的是什么：
//   头像 / 身份切换 / 隐藏经销商价格 / 认证信息 —— 四块合并进一张 profile 主卡，
//   卡内用 1px 分隔线分区；各块的 wx:if 条件与事件绑定必须原样保留。
//
// 为什么写成断言：合并纯属布局改动，回归时很容易把某块又拆成独立 card、
//   或漏掉 wx:if 导致非管理员看到管理员入口（权限问题，不只是观感）。
//
// 运行：node Claw/check-ui-mine-merge.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/mine/mine.wxml'), 'utf8');
const wxss = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/mine/mine.wxss'), 'utf8');

let pass = 0, fail = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
function ok(cond, name, detail) { if (!cond) throw new Error(name + (detail ? ' → ' + detail : '')); }

// 只取 profile 主卡这一段（从 <view class="profile card"> 到它对应的收尾），
// 用「到下一个顶层注释/卡」近似切段：这里主卡之后紧跟隐私提示注释。
function profileBlock(src) {
  const start = src.indexOf('<view class="profile card">');
  if (start < 0) return '';
  const end = src.indexOf('<!-- 隐私授权前置', start);
  return src.slice(start, end > 0 ? end : src.length);
}

function merged(src) {
  const b = profileBlock(src);
  if (!b) return false;
  // 四块都在同一张卡里
  const four = ['profile-top', '当前身份', '隐藏经销商价格', '已认证 · {{roleText}}']
    .every(x => b.includes(x));
  // 不再有独立卡（身份/设置/认证 各自成 card）
  const noStandalone = !/<view wx:if="\{\{realIsAdmin\}\}" class="identity card">/.test(src)
    && !/<view wx:if="\{\{showDealerToggle\}\}" class="settings card">/.test(src)
    && !/<view wx:if="\{\{certified\}\}" class="cert card">/.test(src);
  return four && noStandalone;
}

function conditionsIntact(src) {
  const b = profileBlock(src);
  return /class="profile-sec identity"/.test(b) && /wx:if="\{\{realIsAdmin\}\}"/.test(b)
    && /class="profile-sec settings"/.test(b) && /wx:if="\{\{showDealerToggle\}\}"/.test(b)
    && /class="profile-sec cert"/.test(b) && /wx:if="\{\{certified\}\}"/.test(b);
}

function bindingsIntact(src) {
  const b = profileBlock(src);
  return ['bindtap="switchIdentity"', 'bindchange="onToggleHideDealer"',
    'bindtap="{{registered ? \'goEdit\' : \'\'}}"', 'bindlongpress="onRevealClaim"',
    'checked="{{hideDealerPrice}}"'].every(x => b.includes(x));
}

function dividerOk(css) {
  // 卡内分区用 1px 分隔线，且 profile 是纵向容器
  return /\.profile\s*\{[^}]*flex-direction:\s*column/.test(css)
    && /\.profile-sec\s*\{[^}]*border-top:\s*1px solid/.test(css);
}

/* ── 断言 ── */
t('四块合并进 profile 主卡，不再有独立身份/设置/认证卡', () => {
  ok(merged(wxml), '合并结构被破坏（某块又被拆成独立卡或丢失）');
});
t('三块的条件 wx:if 原样保留（非管理员看不到身份切换）', () => {
  ok(conditionsIntact(wxml), '分区 wx:if 条件缺失或被改');
});
t('原有事件/数据绑定未丢（切换身份、隐藏价格开关、编辑、长按揭示）', () => {
  ok(bindingsIntact(wxml), '合并时漏掉了原有绑定');
});
t('卡内用 1px 分隔线分区（不是已被淘汰的 1rpx）', () => {
  ok(dividerOk(wxss), '分隔线或纵向布局样式缺失');
});
t('三块各只渲染一次（无重复残留节点）', () => {
  ok((wxml.match(/当前身份/g) || []).length === 1, '身份块重复');
  ok((wxml.match(/已认证 · \{\{roleText\}\}/g) || []).length === 1, '认证块重复');
  ok((wxml.match(/bindchange="onToggleHideDealer"/g) || []).length === 1, '价格开关重复');
});
t('view 标签开闭平衡（合并未漏闭合）', () => {
  const opens = (wxml.match(/<view\b(?![^>]*\/>)[^>]*>/g) || []).length;
  const closes = (wxml.match(/<\/view>/g) || []).length;
  ok(opens === closes, 'view 标签不平衡', opens + '/' + closes);
});
t('反向注入：旧结构必须被判据拒绝（防假绿）', () => {
  const old = wxml.replace('class="profile-sec identity"', 'class="identity card"');
  ok(!merged(old), '判据失效：拆回独立身份卡竟然通过');
  ok(!conditionsIntact(wxml.replace('wx:if="{{realIsAdmin}}" class="profile-sec identity"', 'class="profile-sec identity"')), '判据失效：漏掉 wx:if 竟然通过');
  ok(!dividerOk('.profile-sec { border-top: 1rpx solid #eee; }'), '判据失效：1rpx 分隔线竟然通过');
});

(async function run() {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ✓ ' + name); }
    catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + e.message); }
  }
  console.log('\n───────────────────────');
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
