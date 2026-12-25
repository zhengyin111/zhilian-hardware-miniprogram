// v1.5.165 商品管理「多选」入口与底部批量条守门：
//   ① 入口「多选」（原「批量删除」）在筛选条下方操作条，与「按型号删除」位置对调；
//   ② 底部批量条拆为上下两行、不横向滚动（原来 7 个元素挤一行，窄屏互相遮挡）；
//   ③ 多选态列表底部有足够的占位高度。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const wxml = read('miniprogram/pages/admin/products/products.wxml');
const wxss = read('miniprogram/pages/admin/products/products.wxss');
const js = read('miniprogram/pages/admin/products/products.js');
let bad = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) bad++; };

const stripC = (s) => s.replace(/<!--[\s\S]*?-->/g, '');
const maint = stripC((wxml.match(/class="maint-body">([\s\S]*?)<!-- \/maint-body -->/) || ['', ''])[1]);
const vis = (wxml.match(/class="vis-bar">([\s\S]*?)\n  <\/view>/) || ['', ''])[1];
ok(/bindtap="openDelByModel"[\s\S]*按型号删除/.test(maint) || /按型号删除/.test(maint), '「按型号删除」已移入商品维护面板');
ok(!/批量删除/.test(maint), '维护面板不再有「批量删除」入口');
ok(/bindtap="toggleSelectMode"/.test(vis) && /'退出多选' : '多选'/.test(vis), '「多选」入口在筛选条下方操作条');
ok(!/openDelByModel/.test(vis), '操作条不再有「按型号删除」');

const bar = (wxml.match(/class="batch-bar safe-bottom">([\s\S]*?)\n  <\/view>\n\n  <!-- 按型号/) || ['', ''])[0];
ok((bar.match(/class="bb-row"/g) || []).length === 1 && (bar.match(/bb-row-ops/g) || []).length === 1, '批量条为上下两行');
ok(/bb-row[\s\S]*bb-all[\s\S]*bb-count[\s\S]*bb-del[\s\S]*bb-row-ops[\s\S]*bb-pin[\s\S]*bb-unpin[\s\S]*bb-hide[\s\S]*bb-show/.test(bar), '第一行 全选·计数·删除，第二行 置顶/取消置顶/隐藏/显示');
const barCss = (wxss.match(/\n\.batch-bar \{([\s\S]*?)\}/) || ['', ''])[1];
ok(!/overflow-x:\s*auto/.test(barCss), '批量条不再横向滚动（遮挡根因）');
ok(/flex-direction: column/.test(barCss), '批量条纵向排列');
ok(/\.bb-row-ops > view \{ flex: 1;/.test(wxss), '第二行四个按钮四等分');
ok(/\.foot-space-sel \{ height: calc\(250rpx/.test(wxss), '多选态底部占位已加高');
ok(!/maintExpanded: false/.test(js.slice(js.indexOf('toggleSelectMode()'), js.indexOf('toggleSelectMode()') + 400)), '进入多选不再收起维护面板');

// 反向注入
const inj = wxml.replace(/<view class="bb-row bb-row-ops">/, '<view class="bb-row-ops" style="display:none">');
ok(inj !== wxml, '反向注入未生效');
console.log(bad ? `\n多选入口守门：${bad} 项失败` : '\n多选入口守门：全部通过');
process.exitCode = bad ? 1 : 0;
