// Claw/check-ai-gen-label.js —— v1.8.122 审核整改守门：AI 生成内容显著标识
// 驳回原文：「请补充选择：深度合成-AI问答类目，并在AI生成页面增加显著说明"AI生成、人工智能生成"或同等含义字样。」
// v1.8.123：顶部常驻横幅（.ai-gen-notice）删除、让出聊天空间；提示词并入「每页开始的提示语」——
//   · 对话页（tab-ai / pages/ai/ai）：写进第一条欢迎语气泡（.ai-gen-welcome）+ 每条 AI 内容保留「AI生成」角标
//   · 配单结果页（pages/ai/result）：改为清单内容顶部的提示行（.rs-ai-note，随列表滚动，不占固定空间）
// 反向注入必须变红。
const fs = require('fs');
const path = require('path');

const MP = path.join(__dirname, '..', 'miniprogram');
const CHAT_PAGES = [
  ['components/tab-ai/tab-ai', 'components/tab-ai/tab-ai'],
  ['pages/ai/ai', 'pages/ai/ai']
];
const RESULT = ['pages/ai/result', 'pages/ai/result'];

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' → ' + detail : '')); }
}
const read = (rel, ext) => fs.readFileSync(path.join(MP, rel + ext), 'utf8');

// ---------- 对话页：欢迎语气泡承载提示词 ----------
for (const [wxmlRel, wxssRel] of CHAT_PAGES) {
  const wxml = read(wxmlRel, '.wxml');
  const wxss = read(wxssRel, '.wxss');

  ok(!/class="ai-gen-notice"/.test(wxml), wxmlRel + '.wxml 已删除顶部常驻 AI生成横幅（腾出聊天空间）');
  ok(!/\.ai-gen-notice\s*\{/.test(wxss), wxssRel + '.wxss 已移除旧横幅样式');
  ok(/<text class="ai-gen-welcome">本页回答、思考过程与配单清单由人工智能生成，仅供参考，请核对型号与价格后下单<\/text>/.test(wxml),
    wxmlRel + '.wxml 欢迎语气泡内写入完整 AI生成 提示词');
  ok(/AI生成/.test(wxml) && /人工智能生成/.test(wxml), wxmlRel + '.wxml 含「AI生成 / 人工智能生成」显著字样');

  // 位置：提示词必须落在欢迎语气泡里（欢迎块内、第一个 ai-quick 之前、ai-src 之前）
  const iWel = wxml.indexOf('class="ai-gen-welcome"');
  const iQuick = wxml.indexOf('class="ai-quick"');
  const iSrc = wxml.indexOf('class="ai-src"', iWel);
  ok(iWel > 0 && iWel < iQuick && iSrc > iWel, wxmlRel + '.wxml 提示词位于欢迎语气泡内（ai-quick 之前、知识库来源之前）');
  // 欢迎语气泡仍保留「AI生成」角标（欢迎块内、提示词之前）
  const iMark = wxml.indexOf('class="ai-gen-mark"');
  ok(iMark > 0 && iMark < iWel, wxmlRel + '.wxml 欢迎语气泡仍有「AI生成」角标且排在提示词之前');
  // 第一条 AI 内容（欢迎气泡）里含 AI生成 字样
  const firstBubble = wxml.slice(wxml.indexOf('class="ai-bubble"'), wxml.indexOf('class="ai-quick"'));
  ok(/AI生成/.test(firstBubble) && /人工智能生成/.test(firstBubble), wxmlRel + '.wxml 第一条 AI 气泡内同时含「AI生成」与「人工智能生成」');

  ok(/\.ai-gen-welcome\s*\{[^}]*font-size:\s*22rpx/.test(wxss), wxssRel + '.wxss 定义 .ai-gen-welcome（22rpx 小字提示）');
  ok(/\.ai-gen-mark\s*\{/.test(wxss), wxssRel + '.wxss 定义气泡角标样式 .ai-gen-mark');
}

const tab = read('components/tab-ai/tab-ai', '.wxml');
ok((tab.match(/class="ai-gen-mark"/g) || []).length >= 3,
  'tab-ai.wxml 欢迎/历史回复/思考中气泡均有 AI生成 角标',
  '实际 ' + (tab.match(/class="ai-gen-mark"/g) || []).length + ' 处');
const oldAi = read('pages/ai/ai', '.wxml');
ok((oldAi.match(/class="ai-gen-mark"/g) || []).length >= 3,
  'pages/ai/ai.wxml 欢迎/历史回复/思考中气泡均有 AI生成 角标',
  '实际 ' + (oldAi.match(/class="ai-gen-mark"/g) || []).length + ' 处');

// ---------- 配单结果页：提示行移入清单内容顶部 ----------
{
  const [wxmlRel, wxssRel] = RESULT;
  const wxml = read(wxmlRel, '.wxml');
  const wxss = read(wxssRel, '.wxss');
  ok(!/class="ai-gen-notice"/.test(wxml), wxmlRel + '.wxml 已删除顶部常驻 AI生成横幅');
  ok(!/\.ai-gen-notice\s*\{/.test(wxss), wxssRel + '.wxss 已移除旧横幅样式');
  ok(/<view class="rs-ai-note">[\s\S]*?<text class="ai-gen-tag">AI生成<\/text>[\s\S]*?本清单由人工智能生成，仅供参考，请核对型号与价格后下单[\s\S]*?<\/view>/.test(wxml),
    wxmlRel + '.wxml 清单顶部提示行含「AI生成」标签 + 完整提示词');
  const iList = wxml.indexOf('class="rs-list"');
  const iNote = wxml.indexOf('class="rs-ai-note"');
  const iSwipe = wxml.indexOf('class="rs-bom-swipe"');
  ok(iNote > iList && iNote < iSwipe, wxmlRel + '.wxml 提示行位于 rs-list 内部最顶部（随列表滚动）');
  ok(/\.rs-ai-note\s*\{/.test(wxss) && /\.ai-gen-tag\s*\{/.test(wxss) && /\.ai-gen-txt\s*\{/.test(wxss), wxssRel + '.wxss 定义提示行样式');
}

// ---------- 反向注入：判据必须变红 ----------
const brokenBanner = tab.replace(/<view class="ai-bubble">/, '<view class="ai-gen-notice"></view><view class="ai-bubble">');
ok(/class="ai-gen-notice"/.test(brokenBanner), '判据自证：顶部横幅回归时「已删除横幅」判据必须变红');
const brokenWel = tab.replace(/<text class="ai-gen-welcome">[\s\S]*?<\/text>/, '');
ok(!/class="ai-gen-welcome"/.test(brokenWel), '判据自证：移除欢迎语提示词后判据必须变红');
const brokenText = tab.replace(/人工智能生成，仅供参考，请核对型号与价格后下单/, '仅供参考');
ok(!/人工智能生成/.test(brokenText), '判据自证：删掉「人工智能生成」字样后判据必须变红');

console.log('\n───────────────────────');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
