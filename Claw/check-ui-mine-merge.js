// Claw/check-ui-mine-merge.js —— 「我的」页头像资料卡的回归守门（2026-12-17）
//
// 守的是什么：
//   头像 / 昵称 / 管理员 / 手机号 + 身份切换 + 隐藏经销商价格开关 + 认证信息，
//   全部塞进头像右侧的信息区，一张卡、无分隔线分段；各块的 wx:if 条件与
//   按钮/开关事件绑定必须原样保留。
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
  const end = src.indexOf('<!-- 🚨 2026-11-03', start);
  return src.slice(start, end > 0 ? end : src.length);
}

function merged(src) {
  const b = profileBlock(src);
  if (!b) return false;
  // 四块都在同一张卡里，且三块都塞在头像右侧 profile-body 内
  const bodyStart = b.indexOf('class="profile-body"');
  const body = bodyStart >= 0 ? b.slice(bodyStart) : '';
  const inBody = ['当前身份', '隐藏经销商价格', '已认证 · {{roleText}}']
    .every(x => body.includes(x));
  const headOk = b.includes('class="profile-top"') && b.includes('{{nickName}}')
    && b.includes('{{roleText}}') && b.includes('{{phoneMask}}');
  // 不再有独立卡
  const noStandalone = !/<view wx:if="\{\{realIsAdmin\}\}" class="identity card">/.test(src)
    && !/<view wx:if="\{\{showDealerToggle\}\}" class="settings card">/.test(src)
    && !/<view wx:if="\{\{certified\}\}" class="cert card">/.test(src);
  return inBody && headOk && noStandalone;
}

function conditionsIntact(src) {
  const b = profileBlock(src);
  return /wx:if="\{\{realIsAdmin\}\}" class="pb-line"/.test(b)
    && /wx:if="\{\{showDealerToggle\}\}" class="pb-line"/.test(b)
    && /wx:if="\{\{certified\}\}" class="pb-line pb-cert"/.test(b);
}

function bindingsIntact(src) {
  const b = profileBlock(src);
  return ['bindtap="switchIdentity"', 'bindchange="onToggleHideDealer"',
    'bindtap="{{registered ? \'goEdit\' : \'\'}}"', 'bindlongpress="onRevealClaim"',
    'checked="{{hideDealerPrice}}"'].every(x => b.includes(x));
}

function compactOk(css) {
  // 头像行横向排布；不再有卡内分隔线分区（profile-sec 已废弃）
  return /\.profile\s*\{[^}]*display:\s*block/.test(css)
    && /\.profile-top\s*\{[^}]*align-items:\s*flex-start/.test(css)
    && !/\.profile-sec\s*\{/.test(css)
    && !/border-top:\s*1px solid #F0F1F3/.test(css);
}

/* ── 断言 ── */
t('头像/身份/价格开关/认证全塞进头像旁信息区，不再有独立卡', () => {
  ok(merged(wxml), '合并结构被破坏（某块又被拆成独立卡或丢失）');
});
t('三块的条件 wx:if 原样保留（非管理员看不到身份切换）', () => {
  ok(conditionsIntact(wxml), '分区 wx:if 条件缺失或被改');
});
t('原有事件/数据绑定未丢（切换身份、隐藏价格开关、编辑、长按揭示）', () => {
  ok(bindingsIntact(wxml), '合并时漏掉了原有绑定');
});
t('卡内紧凑排布：无 profile-sec 分隔分区、头像行左对齐', () => {
  ok(compactOk(wxss), '仍是旧的四段分隔线布局');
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
  const old = wxml.replace('class="pb-line"', 'class="identity card"');
  ok(!merged(old), '判据失效：拆回独立卡竟然通过');
  ok(!conditionsIntact(wxml.replace('wx:if="{{realIsAdmin}}" class="pb-line"', 'class="pb-line"')), '判据失效：漏掉 wx:if 竟然通过');
  ok(!compactOk('.profile-sec { border-top: 1px solid #F0F1F3; }'), '判据失效：四段分隔线布局竟然通过');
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
