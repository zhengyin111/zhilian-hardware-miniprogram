// Claw/check-ui-mine-merge.js —— 「我的」页头像资料卡回归守门（2026-12-17 三栏版）
//
// 守的是什么：
//   个人资料卡按用户目标样式排成三栏：头像｜昵称+已认证徽章/管理员/手机号｜
//   切换身份胶囊按钮 + 隐藏价格开关。认证徽章紧贴昵称，公司/姓名不在本卡展示。
//   各块 wx:if（realIsAdmin / showDealerToggle / certified）与按钮/开关事件绑定
//   必须原样保留——这是权限问题，不只是观感。
//
// 运行：node Claw/check-ui-mine-merge.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/components/tab-mine/tab-mine.wxml'), 'utf8');
const wxss = fs.readFileSync(path.join(ROOT, 'miniprogram/components/tab-mine/tab-mine.wxss'), 'utf8');

let pass = 0, fail = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
function ok(cond, name, detail) { if (!cond) throw new Error(name + (detail ? ' → ' + detail : '')); }

function profileBlock(src) {
  // v1.5.114：首卡会加 snow-top 类名，按前缀匹配，别写死完整 class 串
  // v1.5.125：资料卡后续加了 hover-class 等属性（card-tap），class 后不再紧跟 '>' —— 按整段开标签匹配
  const hit = src.match(/<view class="profile card[^"]*"[^>]*>/);
  const start = hit ? hit.index : -1;
  if (start < 0) return '';
  const end = src.indexOf('<!-- 🚨 2026-11-03', start);
  return src.slice(start, end > 0 ? end : src.length);
}

// 三栏结构：头像 + profile-body（昵称/认证徽章/角色/手机号）+ profile-actions（按钮/开关）
function threeColumn(src) {
  const b = profileBlock(src);
  if (!b) return false;
  const headOk = b.includes('class="profile-top"') && b.includes('{{nickName}}')
    && b.includes('{{roleText}}') && b.includes('{{phoneMask}}')
    && b.includes('class="avatar-wrap');
  const bodyStart = b.indexOf('class="profile-body"');
  const actionsStart = b.indexOf('class="profile-actions"');
  if (bodyStart < 0 || actionsStart < 0 || actionsStart < bodyStart) return false;
  const body = b.slice(bodyStart, actionsStart);
  const actions = b.slice(actionsStart);
  // 认证徽章紧贴昵称（同一 pb-identity 行），公司/姓名不再本卡展示
  const badgeOk = /class="pb-identity"[\s\S]*?class="cert-badge"[^>]*>已认证</.test(body)
    && !body.includes('{{company}}') && !body.includes('{{realName}}');
  // 操作列含切换按钮 + 隐藏价格开关
  const actionsOk = actions.includes('pa-switch-btn') && actions.includes('pa-price-label')
    && actions.includes('隐藏成本价格') && actions.includes('onToggleHideDealer');
  // 不再有独立卡 / 旧紧凑行
  const noStandalone = !/class="identity card"/.test(src)
    && !/class="settings card"/.test(src) && !/class="cert card"/.test(src)
    && !b.includes('class="pb-line"');
  return headOk && badgeOk && actionsOk && noStandalone;
}

function conditionsIntact(src) {
  const b = profileBlock(src);
  // v1.6.11：切换按钮条件从 realIsAdmin 改为 isSuperAdmin（身份切换只给超管，普通 admin 档员工不需要）
  return /wx:if="\{\{isSuperAdmin\}\}" class="pa-switch-btn\b/.test(b)
    && /wx:if="\{\{showDealerToggle\}\}" class="pa-price-row\b/.test(b)
    && /wx:if="\{\{certified\}\}" class="cert-badge\b/.test(b);
}

function bindingsIntact(src) {
  const b = profileBlock(src);
  // v1.5.97：管理员自助开通入口已取消 —— onRevealClaim / showClaim 必须不再出现（防回归）
  return ['bindtap="switchIdentity"', 'bindchange="onToggleHideDealer"',
    'bindtap="{{registered ? \'goEdit\' : \'\'}}"',
    'checked="{{hideDealerPrice}}"'].every(x => b.includes(x))
    && !/onRevealClaim|showClaim|onClaimAdmin/.test(src);
}

function cssOk(css) {
  // 头像圆角方形（card 档）；三栏 flex 横排；操作列右对齐；无旧分隔线
  return /\.profile-top\s*\{[^}]*display:\s*flex/.test(css)
    && /\.avatar,\s*\.avatar-ph\s*\{[^}]*border-radius:\s*var\(--radius-card\)/.test(css)
    && /\.profile-body\s*\{[^}]*flex:\s*1/.test(css)
    && /\.profile-actions\s*\{[^}]*align-items:\s*flex-end/.test(css)
    && !/\.profile-sec\s*\{/.test(css);
}

/* ── 断言 ── */
t('三栏结构完整（头像｜信息｜操作列），认证徽章贴昵称、公司姓名不占卡高', () => {
  ok(threeColumn(wxml), '三栏结构被破坏');
});
t('三块条件 wx:if 原样保留（非管理员看不到切换按钮/开关）', () => {
  ok(conditionsIntact(wxml), '分区 wx:if 条件缺失或被改');
});
t('事件/数据绑定未丢（切换身份、隐藏价格、编辑、长按揭示）', () => {
  ok(bindingsIntact(wxml), '漏掉了原有绑定');
});
t('样式对齐目标图：头像圆角方形、操作列右对齐、无旧分隔分区', () => {
  ok(cssOk(wxss), '样式仍是旧紧凑行或未对齐目标图');
});
t('关键节点各只渲染一次（无重复残留）', () => {
  ok((wxml.match(/class="cert-badge"/g) || []).length === 1, '认证徽章重复');
  ok((wxml.match(/bindchange="onToggleHideDealer"/g) || []).length === 1, '价格开关重复');
  ok((wxml.match(/bindtap="switchIdentity"/g) || []).length === 1, '切换按钮重复');
});
t('view 标签开闭平衡', () => {
  const opens = (wxml.match(/<view\b(?![^>]*\/>)[^>]*>/g) || []).length;
  const closes = (wxml.match(/<\/view>/g) || []).length;
  ok(opens === closes, 'view 标签不平衡', opens + '/' + closes);
});
t('反向注入：旧结构/旧样式必须被判据拒绝（防假绿）', () => {
  ok(!threeColumn(wxml.replace('class="profile-actions"', 'class="identity card"')), '判据失效：拆回独立卡竟通过');
  ok(!conditionsIntact(wxml.replace(/wx:if="\{\{isSuperAdmin\}\}"\s+class="pa-switch-btn/, 'class="pa-switch-btn')), '判据失效：漏 wx:if 竟通过');
  ok(!cssOk('.avatar, .avatar-ph { border-radius: var(--radius-pill); }'), '判据失效：头像回到正圆竟通过');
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
