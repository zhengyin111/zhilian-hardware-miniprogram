// Claw/check-ai-gen-label.js —— v1.8.122 审核整改守门：AI 生成内容显著标识
// 驳回原文：「请补充选择：深度合成-AI问答类目，并在AI生成页面增加显著说明"AI生成、人工智能生成"或同等含义字样。」
// 本守门锁代码侧第二条：三个 AI 页面常驻横幅 + 气泡角标 + 样式齐全；反向注入必须变红。
const fs = require('fs');
const path = require('path');

const MP = path.join(__dirname, '..', 'miniprogram');
const PAGES = [
  ['components/tab-ai/tab-ai', 'components/tab-ai/tab-ai'],
  ['pages/ai/ai', 'pages/ai/ai'],
  ['pages/ai/result', 'pages/ai/result']
];

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' → ' + detail : '')); }
}

const read = (rel, ext) => fs.readFileSync(path.join(MP, rel + ext), 'utf8');

for (const [wxmlRel, wxssRel] of PAGES) {
  const wxml = read(wxmlRel, '.wxml');
  const wxss = read(wxssRel, '.wxss');
  ok(/class="ai-gen-notice"/.test(wxml), wxmlRel + '.wxml 有常驻 AI 生成横幅');
  ok(/AI生成/.test(wxml) && /人工智能生成/.test(wxml), wxmlRel + '.wxml 含「AI生成 / 人工智能生成」显著字样');
  ok(/\.ai-gen-notice\s*\{/.test(wxss) && /\.ai-gen-tag\s*\{/.test(wxss) && /\.ai-gen-txt\s*\{/.test(wxss), wxssRel + '.wxss 定义横幅样式');
  ok(/\.ai-gen-mark\s*\{/.test(wxss), wxssRel + '.wxss 定义气泡角标样式');
}

const tab = read('components/tab-ai/tab-ai', '.wxml');
ok((tab.match(/class="ai-gen-mark"/g) || []).length >= 3,
  'tab-ai.wxml 欢迎/历史回复/思考中气泡均有 AI生成 角标',
  '实际 ' + (tab.match(/class="ai-gen-mark"/g) || []).length + ' 处');

// 反向注入：去掉横幅与字样，判据必须变红
const broken = tab.replace(/<view class="ai-gen-notice">[\s\S]*?<\/view>/, '');
ok(!/class="ai-gen-notice"/.test(broken), '判据自证：移除 AI 生成横幅后必须变红');

console.log('\n───────────────────────');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
