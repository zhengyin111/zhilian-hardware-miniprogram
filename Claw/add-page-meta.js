// 一次性脚本：给所有页面接入主题系统
//  ① wxml 首行插入 <page-meta page-style="{{themeStyle}}" />
//  ② js 里 Page({...}) → Page(themed({...}))，并 require utils/theme
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', 'miniprogram');
const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8').replace(/\/\/[^\n]*/g, ''));
const pages = appJson.pages.slice();
(appJson.subpackages || []).forEach((sp) => sp.pages.forEach((p) => pages.push(sp.root + '/' + p)));

let wxmlDone = 0, jsDone = 0, skipped = [];
pages.forEach((p) => {
  const wxmlPath = path.join(ROOT, p + '.wxml');
  const jsPath = path.join(ROOT, p + '.js');
  if (fs.existsSync(wxmlPath)) {
    let s = fs.readFileSync(wxmlPath, 'utf8');
    if (!/<page-meta/.test(s)) {
      s = '<page-meta page-style="{{themeStyle}}" />\n' + s;
      fs.writeFileSync(wxmlPath, s);
      wxmlDone++;
    }
  }
  if (fs.existsSync(jsPath)) {
    let s = fs.readFileSync(jsPath, 'utf8');
    if (/Page\(\s*\{/.test(s) && !/utils\/theme/.test(s)) {
      const rel = path.relative(path.dirname(jsPath), path.join(ROOT, 'utils/theme')).replace(/\\/g, '/');
      s = "const { themed } = require('" + rel + "');\n" + s;
      s = s.replace(/Page\(\s*\{/, 'Page(themed({');
      // 文件末尾最后一个 `});` 收口改 `}));`
      const idx = s.lastIndexOf('});');
      if (idx >= 0) s = s.slice(0, idx) + '}));' + s.slice(idx + 3);
      fs.writeFileSync(jsPath, s);
      jsDone++;
    } else if (!/Page\(\s*\{/.test(s)) {
      skipped.push(p + ' (no Page({)');
    }
  }
});
console.log('wxml:', wxmlDone, 'js:', jsDone, 'skipped:', skipped.length);
skipped.forEach((x) => console.log('  skip', x));
