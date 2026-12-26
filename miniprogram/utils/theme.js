// utils/theme.js —— 外观模式（日间/夜间/跟随系统）+ 主题（通用/圣诞/2027 新年）· v1.5.118 / v1.8.84
//
// 机制：
//   · 模式与主题都持久化在本机 storage；任何页面/组件都能读，也能订阅变化。
//   · resolvedDark()：dark = 强制夜间；light = 强制日间；system = 跟随系统（wx.getSystemInfoSync().theme）。
//   · pageStyle()：返回一段内联 CSS（注入 <page-meta page-style>）——
//     ① 手动模式时显式写出整套变量（内联优先级最高，能压过 app.wxss 的
//        @media(prefers-color-scheme) 系统跟随规则，实现「系统暗但我强制日间」）；
//     ② 圣诞主题时注入彩带变量 --card-ring 与卡顶积雪图 --snow-cap
//        （app.wxss 的 .card::before / .card.snow-top::after 分别消费）。
//   · themed(PageConfig)：页面包装器 —— 注入 themeStyle 数据 + 订阅变化，页面 wxml
//     第一行加 <page-meta page-style="{{themeStyle}}" /> 即可全页生效。
const MODE_KEY = 'ui.appearanceMode'; // light | dark | system
const THEME_KEY = 'ui.theme';         // default | christmas | newyear

const LIGHT_VARS = [
  '--glass-card: linear-gradient(180deg, rgba(255, 255, 255, 0.42) 0%, rgba(255, 255, 255, 0.20) 100%)',
  '--glass-card-strong: linear-gradient(180deg, rgba(255, 255, 255, 0.62) 0%, rgba(255, 255, 255, 0.38) 100%)',
  '--glass-border: rgba(255, 255, 255, 0.88)',
  '--glass-highlight: inset 0 2rpx 2rpx rgba(255, 255, 255, 0.92)',
  '--glass-shadow: 0 12rpx 28rpx rgba(30, 58, 138, 0.10)',
  '--glass-tab-bg: linear-gradient(180deg, rgba(255, 255, 255, 0.46) 0%, rgba(255, 255, 255, 0.22) 100%)',
  '--page-bg: linear-gradient(180deg, #EAF2FF 0%, #F3EEFF 45%, #E7F8F3 100%)',
  '--page-bg-solid: #E9EEF8',
  '--glass-bg-image: radial-gradient(120% 70% at 8% 0%, #C2D8FF 0%, rgba(194, 216, 255, 0) 62%), radial-gradient(110% 70% at 100% 8%, #DCC8FF 0%, rgba(220, 200, 255, 0) 60%), radial-gradient(120% 80% at 50% 100%, #BFF0E5 0%, rgba(191, 240, 229, 0) 64%)',
  '--glass-bg-canvas: radial-gradient(120% 70% at 8% 0%, #C2D8FF 0%, rgba(194, 216, 255, 0) 62%), radial-gradient(110% 70% at 100% 8%, #DCC8FF 0%, rgba(220, 200, 255, 0) 60%), radial-gradient(120% 80% at 50% 100%, #BFF0E5 0%, rgba(191, 240, 229, 0) 64%), #E9EEF8',
  '--color-primary: #2563EB', '--color-primary-bg: #EBF2FF',
  '--color-bg: #F5F6F8', '--color-bg-soft: #F3F4F6', '--color-card: #FFFFFF',
  '--color-input-bg: #F7F8FA',
  '--color-border: #E5E7EB',
  '--color-text: #18191C', '--color-text-2: #4B5563', '--color-text-3: #8A8A93',
  '--t1: #18191C', '--t2: #4B5563', '--t3: #8A8A93',
  '--sheet-bg: rgba(255, 255, 255, 0.96)',
  '--mask-bg: rgba(15, 23, 42, 0.4)', '--mask-soft: rgba(15, 23, 42, 0.16)',
  '--press-bg: rgba(17, 24, 39, 0.05)',
  '--color-cost-bg: #FFF7E0', '--color-retail-bg: #E6F7F0', '--color-dealer-bg: #FDECEC',
  // 商品无图占位（v1.5.124）：底色、描边、图标填充整体加深，避免在原玻璃卡上过淡
  '--ph-bg: linear-gradient(180deg, #E3EBF7 0%, #CFDCEE 100%)', '--ph-line: #6E84A3', '--ph-fill: #8FA5C2'
].join('; ');

const DARK_VARS = [
  '--glass-card: linear-gradient(180deg, rgba(30, 38, 54, 0.72) 0%, rgba(22, 28, 42, 0.58) 100%)',
  '--glass-card-strong: linear-gradient(180deg, rgba(34, 42, 60, 0.94) 0%, rgba(26, 32, 48, 0.86) 100%)',
  '--glass-border: rgba(148, 163, 184, 0.38)',
  '--glass-highlight: inset 0 2rpx 2rpx rgba(255, 255, 255, 0.12)',
  '--glass-shadow: 0 12rpx 28rpx rgba(0, 0, 0, 0.36)',
  '--glass-tab-bg: linear-gradient(180deg, rgba(24, 31, 46, 0.94) 0%, rgba(15, 21, 33, 0.90) 100%)',
  '--page-bg: linear-gradient(180deg, #0B1220 0%, #101828 50%, #0C1526 100%)',
  '--page-bg-solid: #0C1526',
  '--glass-bg-image: radial-gradient(120% 70% at 8% 0%, rgba(56, 89, 168, 0.38) 0%, rgba(56, 89, 168, 0) 62%), radial-gradient(110% 70% at 100% 8%, rgba(108, 74, 182, 0.32) 0%, rgba(108, 74, 182, 0) 60%), radial-gradient(120% 80% at 50% 100%, rgba(23, 108, 92, 0.32) 0%, rgba(23, 108, 92, 0) 64%)',
  '--glass-bg-canvas: radial-gradient(120% 70% at 8% 0%, rgba(56, 89, 168, 0.38) 0%, rgba(56, 89, 168, 0) 62%), radial-gradient(110% 70% at 100% 8%, rgba(108, 74, 182, 0.32) 0%, rgba(108, 74, 182, 0) 60%), radial-gradient(120% 80% at 50% 100%, rgba(23, 108, 92, 0.32) 0%, rgba(23, 108, 92, 0) 64%), #0C1526',
  '--color-primary: #7EAEFF', '--color-primary-bg: rgba(59, 130, 246, 0.18)',
  '--color-bg: #0B1220', '--color-bg-soft: #151D2C', '--color-card: #1A2233',
  '--color-input-bg: #1B2436',
  '--color-border: rgba(148, 163, 184, 0.28)',
  '--color-text: #F2F4F8', '--color-text-2: #CBD3E0', '--color-text-3: #A2ADBD',
  '--t1: #F2F4F8', '--t2: #CBD3E0', '--t3: #A2ADBD',
  '--sheet-bg: rgba(24, 31, 46, 0.98)',
  '--mask-bg: rgba(0, 0, 0, 0.62)', '--mask-soft: rgba(0, 0, 0, 0.42)',
  '--press-bg: rgba(255, 255, 255, 0.10)',
  '--color-cost-bg: rgba(183, 121, 31, 0.24)', '--color-retail-bg: rgba(16, 185, 129, 0.20)', '--color-dealer-bg: rgba(239, 68, 68, 0.22)',
  // 商品无图占位（v1.5.124）：夜间用深蓝灰底 + 较亮图标，保持同等对比度
  '--ph-bg: linear-gradient(180deg, #26324A 0%, #1B2539 100%)', '--ph-line: #9DB0CB', '--ph-fill: #607A9D'
].join('; ');

// 彩带只走卡片外沿：--xmas-edge 控制缠绕宽度，--card-ring 供四条边切片取色。
const XMAS_RING = [
  '--xmas-edge: 6rpx',
  '--card-ring: repeating-linear-gradient(45deg, rgba(224, 49, 49, 0.92) 0 8rpx, rgba(255, 255, 255, 0.94) 8rpx 16rpx, rgba(47, 158, 68, 0.92) 16rpx 24rpx, rgba(255, 255, 255, 0.94) 24rpx 32rpx)'
].join('; ');
// 卡顶积雪（v1.5.150）：恢复旧版好看的波浪雪堆 —— 上沿 4 座圆润起伏的雪丘（不规则高低/间距），
// 平底与卡片顶部彩带下沿齐平，底部向下垂 5 条细长尖头雪泪（旧版 v1.5.117~139 同构路径，微信可正常光栅化）。
// 容器 top:-27rpx / height:90rpx（viewBox 120 → 0.75rpx/单位）→ 卡顶线 y=36、彩带下沿 y=44（雪堆平底），
// 上沿雪丘峰顶 y≈4 → 高出卡顶约 24rpx；雪泪垂到 y=76~104 → 卡内 30~51rpx。
// v1.5.152：两端小雪泪再向两侧收（尖端中心左 x≈3.5 / 右 x≈396.7，贴住雪层左右边），
// 雪层容器同步去掉左右 10rpx 内收（与卡片彩带同宽），雪泪落到卡片左右角上。
const SNOW_SVG_B64 = 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0MDAgMTIwIiBwcmVzZXJ2ZUFzcGVjdFJhdGlvPSJub25lIj4KPGRlZnM+CjxsaW5lYXJHcmFkaWVudCBpZD0iZyIgeDE9IjAiIHkxPSIwIiB4Mj0iMCIgeTI9IjEiPgo8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiNmZmZmZmYiLz4KPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjZWFmMmZmIi8+CjwvbGluZWFyR3JhZGllbnQ+CjwvZGVmcz4KPHBhdGggZmlsbD0idXJsKCNnKSIgZD0iTTAgMzAKIEMgMzAgNiwgNzAgNCwgMTAwIDI0CiBDIDEyNSA0MCwgMTUwIDE0LCAxODUgMjAKIEMgMjE1IDI1LCAyMzUgOCwgMjY4IDE4CiBDIDMwMCAyOCwgMzMwIDEwLCAzNjAgMjIKIEMgMzc4IDI5LCAzOTAgMjgsIDQwMCAyNAogTDQwMCAzNAogTDM5OS40IDM0CiBDIDM5OS4yIDM0IDM5OSAzOSAzOTguNyA0OCBDIDM5OC40IDU4IDM5NS4yIDU4IDM5NC45IDQ4IEMgMzk0LjYgMzkgMzkzLjggMzQgMzkyLjYgMzQKIEwzODggMzQKIEMgMzg3IDM0IDM4NiA0MCAzODUgNzggQyAzODQgOTIgMzc2IDkyIDM3NSA3OCBDIDM3MyA0NCAzNzIgMzYgMzY2IDM2CiBMMzU4IDM2IEMgMzU0IDM2IDM1MiA0NCAzNTEgNjQgQyAzNTAgNzYgMzQzIDc2IDM0MiA2NCBDIDM0MCA0NCAzMzggMzggMzMyIDM4CiBMMzAwIDM4IEMgMjk2IDM4IDI5NCA0NiAyOTMgNzAgQyAyOTIgODQgMjg0IDg0IDI4MyA3MCBDIDI4MSA0NiAyNzkgNDAgMjcyIDQwCiBMMTIwIDQwIEMgMTE0IDQwIDExMiA0OCAxMTEgODggQyAxMTAgMTA0IDEwMSAxMDQgMTAwIDg4IEMgOTggNTAgOTYgNDIgODggNDIKIEw2MCA0MiBDIDU1IDQyIDUzIDUwIDUyIDcyIEMgNTEgODYgNDMgODYgNDIgNzIgQyA0MCA1MCAzOCA0NCAzMCA0NAogTDkgNDQKIEMgNy40IDQ0IDcgNDkgNi42IDU4IEMgNi4yIDY4IDEuMiA2OCAwLjggNTggQyAwLjUgNDkgMC4yIDQ0IDAgNDQKIEwwIDMwIFoiLz4KPC9zdmc+';
const XMAS_SNOW_CAP = '--snow-cap: url("data:image/svg+xml;base64,' + SNOW_SVG_B64 + '")';

// ══ v1.8.84：2027 新年主题（羊年）══
//   2027 = 丁未（羊）年 —— 整体红金，三件装饰都走内联 SVG（与圣诞同机制）：
//     ① 卡片内沿金边：--card-ring / --xmas-edge 复用同一组切片变量（.card::before 无需新增选择器）
//     ② 卡顶金云纹金边：--snow-cap（同一挂点 .card.snow-top::after）
//     ③ dock 左：新年小羊（红围巾 + 金铃铛，羊年吉祥物）/ 右：红灯笼（金穗）
const NEWYEAR_RING = [
  '--xmas-edge: 6rpx',
  '--card-ring: linear-gradient(90deg, #F7C948 0%, #FFF2C6 25%, #F7C948 50%, #FFF2C6 75%, #F7C948 100%)'
].join('; ');
const SHEEP_SVG_B64 = 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNjAgMTgwIj4KICA8IS0tIOWwj+e+iu+8mue6oumHkeaWsOW5tO+8iDIwMjcg576K5bm077yJLS0+CiAgPGRlZnM+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9Indvb2wiIHgxPSIwIiB5MT0iMCIgeDI9IjAiIHkyPSIxIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjRkZGRkZGIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI0YyRTZEMiIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iZ29sZCIgeDE9IjAiIHkxPSIwIiB4Mj0iMCIgeTI9IjEiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiNGRkU1OEEiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjRjBBODFFIi8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogIDwvZGVmcz4KICA8IS0tIOWbm+i2syAtLT4KICA8cmVjdCB4PSI1MiIgeT0iMTMyIiB3aWR0aD0iMTQiIGhlaWdodD0iMzAiIHJ4PSI2IiBmaWxsPSIjNEEzQTMyIi8+CiAgPHJlY3QgeD0iOTYiIHk9IjEzMiIgd2lkdGg9IjE0IiBoZWlnaHQ9IjMwIiByeD0iNiIgZmlsbD0iIzRBM0EzMiIvPgogIDxyZWN0IHg9IjY2IiB5PSIxMzgiIHdpZHRoPSIxMyIgaGVpZ2h0PSIyNCIgcng9IjYiIGZpbGw9IiM2MzUwNEEiLz4KICA8cmVjdCB4PSI4NCIgeT0iMTM4IiB3aWR0aD0iMTMiIGhlaWdodD0iMjQiIHJ4PSI2IiBmaWxsPSIjNjM1MDRBIi8+CiAgPCEtLSDouqvkvZPnu5Lmr5sgLS0+CiAgPGNpcmNsZSBjeD0iNjAiIGN5PSIxMTIiIHI9IjI2IiBmaWxsPSJ1cmwoI3dvb2wpIi8+CiAgPGNpcmNsZSBjeD0iOTIiIGN5PSIxMTIiIHI9IjI2IiBmaWxsPSJ1cmwoI3dvb2wpIi8+CiAgPGNpcmNsZSBjeD0iNDYiIGN5PSIxMjIiIHI9IjE1IiBmaWxsPSJ1cmwoI3dvb2wpIi8+CiAgPGNpcmNsZSBjeD0iMTEyIiBjeT0iMTIyIiByPSIxNSIgZmlsbD0idXJsKCN3b29sKSIvPgogIDxjaXJjbGUgY3g9Ijc2IiBjeT0iMTAwIiByPSIyNiIgZmlsbD0idXJsKCN3b29sKSIvPgogIDxjaXJjbGUgY3g9IjEwNCIgY3k9IjEwMCIgcj0iMjAiIGZpbGw9InVybCgjd29vbCkiLz4KICA8IS0tIOe6ouWbtOW3viAtLT4KICA8cGF0aCBkPSJNNDYgMTAwIEM2MCAxMTIgOTYgMTEyIDExMiA5OCBMMTE2IDExMCBDOTggMTI0IDU4IDEyNCA0MiAxMTIgWiIgZmlsbD0iI0U1MzUyQiIvPgogIDxwYXRoIGQ9Ik0xMDYgMTA4IEwxMzIgMTE4IEwxMjggMTM0IEwxMDQgMTIwIFoiIGZpbGw9IiNDODFFMUUiLz4KICA8Y2lyY2xlIGN4PSIxMjIiIGN5PSIxMjIiIHI9IjMuMiIgZmlsbD0idXJsKCNnb2xkKSIvPgogIDwhLS0g5aS0IC0tPgogIDxlbGxpcHNlIGN4PSIxMDIiIGN5PSI2MiIgcng9IjMwIiByeT0iMjgiIGZpbGw9InVybCgjd29vbCkiLz4KICA8IS0tIOiAs+actSAtLT4KICA8ZWxsaXBzZSBjeD0iNjgiIGN5PSI2NCIgcng9IjEzIiByeT0iNyIgZmlsbD0iIzRBM0EzMiIgdHJhbnNmb3JtPSJyb3RhdGUoLTI4IDY4IDY0KSIvPgogIDxlbGxpcHNlIGN4PSIxMzQiIGN5PSI2NCIgcng9IjEzIiByeT0iNyIgZmlsbD0iIzRBM0EzMiIgdHJhbnNmb3JtPSJyb3RhdGUoMjggMTM0IDY0KSIvPgogIDwhLS0g6IS4IC0tPgogIDxlbGxpcHNlIGN4PSIxMDAiIGN5PSI3MCIgcng9IjE3IiByeT0iMTYiIGZpbGw9IiNGN0RGQzYiLz4KICA8IS0tIOmineWJjee7kuavmyAtLT4KICA8Y2lyY2xlIGN4PSI4NCIgY3k9IjQ2IiByPSIxMSIgZmlsbD0idXJsKCN3b29sKSIvPgogIDxjaXJjbGUgY3g9Ijk4IiBjeT0iNDAiIHI9IjEyIiBmaWxsPSJ1cmwoI3dvb2wpIi8+CiAgPGNpcmNsZSBjeD0iMTEyIiBjeT0iNDQiIHI9IjEwIiBmaWxsPSJ1cmwoI3dvb2wpIi8+CiAgPCEtLSDnnLznnZsv6by7L+iFrue6oiAtLT4KICA8Y2lyY2xlIGN4PSI5MCIgY3k9IjY4IiByPSIzLjIiIGZpbGw9IiMyQjJBMjgiLz4KICA8Y2lyY2xlIGN4PSIxMTAiIGN5PSI2OCIgcj0iMy4yIiBmaWxsPSIjMkIyQTI4Ii8+CiAgPGNpcmNsZSBjeD0iOTEuMiIgY3k9IjY2LjgiIHI9IjEuMSIgZmlsbD0iI0ZGRkZGRiIvPgogIDxjaXJjbGUgY3g9IjExMS4yIiBjeT0iNjYuOCIgcj0iMS4xIiBmaWxsPSIjRkZGRkZGIi8+CiAgPGVsbGlwc2UgY3g9IjEwMCIgY3k9Ijc4IiByeD0iNC4yIiByeT0iMy4yIiBmaWxsPSIjQzk3QTVFIi8+CiAgPGNpcmNsZSBjeD0iODAiIGN5PSI3OCIgcj0iNC4yIiBmaWxsPSIjRjI5QzhDIiBvcGFjaXR5PSIuNTUiLz4KICA8Y2lyY2xlIGN4PSIxMjAiIGN5PSI3OCIgcj0iNC4yIiBmaWxsPSIjRjI5QzhDIiBvcGFjaXR5PSIuNTUiLz4KICA8IS0tIOmHkemTg+mTmyAtLT4KICA8Y2lyY2xlIGN4PSIxMDAiIGN5PSI5MiIgcj0iNS40IiBmaWxsPSJ1cmwoI2dvbGQpIiBzdHJva2U9IiNEOThFMTYiIHN0cm9rZS13aWR0aD0iMS40Ii8+CiAgPGNpcmNsZSBjeD0iMTAwIiBjeT0iOTUuNCIgcj0iMS40IiBmaWxsPSIjOEE1QTEwIi8+CiAgPCEtLSDlpLTpobbph5Hnrpfnm5gv56Wl5LqR5bCP6aWw77ya57qi5a6d55+z5bi957uTIC0tPgogIDxjaXJjbGUgY3g9IjEwMCIgY3k9IjMwIiByPSI2LjQiIGZpbGw9IiNFNTM1MkIiLz4KICA8Y2lyY2xlIGN4PSIxMDAiIGN5PSIzMCIgcj0iMi42IiBmaWxsPSJ1cmwoI2dvbGQpIi8+Cjwvc3ZnPgo=';
const NEWYEAR_SHEEP = '--xmas-sheep: url("data:image/svg+xml;base64,' + SHEEP_SVG_B64 + '")';
const LANTERN_SVG_B64 = 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTYwIj4KICA8ZGVmcz4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0ibGIiIHgxPSIwIiB5MT0iMCIgeDI9IjAiIHkyPSIxIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjRkY3QTZCIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iMC41IiBzdG9wLWNvbG9yPSIjRTUzNTJCIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI0I1MTcxNyIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0ibGciIHgxPSIwIiB5MT0iMCIgeDI9IjAiIHkyPSIxIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjRkZFNThBIi8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI0VGOUYxQyIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICA8L2RlZnM+CiAgPCEtLSDmjILnu7MgLS0+CiAgPHBhdGggZD0iTTUwIDIgTDUwIDIyIiBzdHJva2U9IiNFRjlGMUMiIHN0cm9rZS13aWR0aD0iMyIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+CiAgPGNpcmNsZSBjeD0iNTAiIGN5PSI4IiByPSI0LjQiIGZpbGw9InVybCgjbGcpIi8+CiAgPCEtLSDkuIrluL0gLS0+CiAgPHJlY3QgeD0iMzQiIHk9IjIyIiB3aWR0aD0iMzIiIGhlaWdodD0iOSIgcng9IjQiIGZpbGw9InVybCgjbGcpIi8+CiAgPCEtLSDnga/nrLzkuLvkvZMgLS0+CiAgPGVsbGlwc2UgY3g9IjUwIiBjeT0iNzIiIHJ4PSIzNiIgcnk9IjQyIiBmaWxsPSJ1cmwoI2xiKSIvPgogIDwhLS0g56uW5qOxIC0tPgogIDxwYXRoIGQ9Ik01MCAzMCBDMzYgNDQgMzYgMTAwIDUwIDExNCIgc3Ryb2tlPSJyZ2JhKDI1NSwyNTUsMjU1LC4yOCkiIHN0cm9rZS13aWR0aD0iMyIgZmlsbD0ibm9uZSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+CiAgPHBhdGggZD0iTTUwIDMwIEM2NCA0NCA2NCAxMDAgNTAgMTE0IiBzdHJva2U9InJnYmEoMjU1LDI1NSwyNTUsLjI4KSIgc3Ryb2tlLXdpZHRoPSIzIiBmaWxsPSJub25lIiBzdHJva2UtbGluZWNhcD0icm91bmQiLz4KICA8ZWxsaXBzZSBjeD0iNTAiIGN5PSI3MiIgcng9IjIwIiByeT0iNDIiIGZpbGw9Im5vbmUiIHN0cm9rZT0icmdiYSgyNTUsMjU1LDI1NSwuMTgpIiBzdHJva2Utd2lkdGg9IjIuNCIvPgogIDwhLS0g6auY5YWJIC0tPgogIDxlbGxpcHNlIGN4PSIzOCIgY3k9IjU2IiByeD0iOCIgcnk9IjE0IiBmaWxsPSIjRkZGRkZGIiBvcGFjaXR5PSIwLjI4IiB0cmFuc2Zvcm09InJvdGF0ZSgtMTggMzggNTYpIi8+CiAgPCEtLSDkuIvluL0gLS0+CiAgPHJlY3QgeD0iMzYiIHk9IjExMiIgd2lkdGg9IjI4IiBoZWlnaHQ9IjkiIHJ4PSI0IiBmaWxsPSJ1cmwoI2xnKSIvPgogIDwhLS0g6YeR56mXIC0tPgogIDxwYXRoIGQ9Ik01MCAxMjEgTDUwIDEyOCIgc3Ryb2tlPSIjRUY5RjFDIiBzdHJva2Utd2lkdGg9IjMiLz4KICA8cGF0aCBkPSJNNDQgMTI4IEw0MCAxNTIgTTQ3IDEyOCBMNDYgMTU1IE01MCAxMjggTDUwIDE1NyBNNTMgMTI4IEw1NCAxNTUgTTU2IDEyOCBMNjAgMTUyIiBzdHJva2U9InVybCgjbGcpIiBzdHJva2Utd2lkdGg9IjMuMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+CiAgPGNpcmNsZSBjeD0iNTAiIGN5PSIxMjgiIHI9IjQuNCIgZmlsbD0idXJsKCNsZykiLz4KPC9zdmc+Cg==';
const NEWYEAR_LANTERN = '--xmas-lantern: url("data:image/svg+xml;base64,' + LANTERN_SVG_B64 + '")';
const NY_CAP_SVG_B64 = 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0MDAgMTIwIiBwcmVzZXJ2ZUFzcGVjdFJhdGlvPSJub25lIj4KICA8ZGVmcz4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iYyIgeDE9IjAiIHkxPSIwIiB4Mj0iMCIgeTI9IjEiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiNGRkY3RTYiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjRkZFM0IwIi8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogIDwvZGVmcz4KICA8IS0tIOmhtumDqOmHkei+ueS6keW4pu+8mui0tOedgOWNoeeJh+S4iuayv++8jOWuveW6puS4juWNoeeJh+WQjOWuve+8jOS4pOerr+W5s+aUtiAtLT4KICA8cGF0aCBmaWxsPSJ1cmwoI2MpIiBkPSJNMCAyNCBDIDI2IDgsIDYyIDYsIDkyIDIwIEMgMTE4IDMyLCAxNDQgMTQsIDE3NiAyMCBDIDIwMiAyNSwgMjIyIDEwLCAyNTIgMTggQyAyODIgMjYsIDMwOCAxMiwgMzM4IDIyIEMgMzYwIDI5LCAzODIgMjYsIDQwMCAyMiBMIDQwMCAzNCBMIDAgMzQgWiIvPgogIDwhLS0g5Lit5aSu57qi57uTICsg5Lik5L6n5rWB5LqRIC0tPgogIDxlbGxpcHNlIGN4PSIyMDAiIGN5PSIxNCIgcng9IjI2IiByeT0iOSIgZmlsbD0iI0U1MzUyQiIvPgogIDxlbGxpcHNlIGN4PSIyMDAiIGN5PSIxNCIgcng9IjI2IiByeT0iOSIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjRjBBODFFIiBzdHJva2Utd2lkdGg9IjIuMiIvPgogIDxwYXRoIGQ9Ik0xNzggMTQgTDIwMCAyIEwyMjIgMTQgTDIwMCAyNiBaIiBmaWxsPSIjRjBBODFFIi8+CiAgPGNpcmNsZSBjeD0iMjAwIiBjeT0iMTQiIHI9IjQuNiIgZmlsbD0iI0ZGRjdFNiIvPgogIDwhLS0g5Lik5L6n5bCP5LqR5py1IC0tPgogIDxnIGZpbGw9IiNGRkZGRkYiIG9wYWNpdHk9IjAuOTYiPgogICAgPGVsbGlwc2UgY3g9Ijg4IiBjeT0iMjciIHJ4PSIxNiIgcnk9IjYiLz4KICAgIDxlbGxpcHNlIGN4PSIxMDAiIGN5PSIyNCIgcng9IjEwIiByeT0iNSIvPgogICAgPGVsbGlwc2UgY3g9IjMxMiIgY3k9IjI3IiByeD0iMTYiIHJ5PSI2Ii8+CiAgICA8ZWxsaXBzZSBjeD0iMzAwIiBjeT0iMjQiIHJ4PSIxMCIgcnk9IjUiLz4KICA8L2c+CiAgPCEtLSDmqpDkuIvlnoIgMyDmnaHph5HnqZcgLS0+CiAgPGcgZmlsbD0iI0YwQTgxRSI+CiAgICA8cmVjdCB4PSIxNTAiIHk9IjMyIiB3aWR0aD0iNSIgaGVpZ2h0PSIxMiIgcng9IjIuNSIvPgogICAgPHJlY3QgeD0iMjQ3IiB5PSIzMiIgd2lkdGg9IjUiIGhlaWdodD0iMTIiIHJ4PSIyLjUiLz4KICAgIDxyZWN0IHg9IjY2IiB5PSIzMiIgd2lkdGg9IjQiIGhlaWdodD0iOSIgcng9IjIiLz4KICAgIDxyZWN0IHg9IjMzMSIgeT0iMzIiIHdpZHRoPSI0IiBoZWlnaHQ9IjkiIHJ4PSIyIi8+CiAgPC9nPgo8L3N2Zz4K';
const NEWYEAR_CAP = '--snow-cap: url("data:image/svg+xml;base64,' + NY_CAP_SVG_B64 + '")';

let systemDark = false;
try {
  const si = wx.getAppBaseInfo ? wx.getAppBaseInfo() : wx.getSystemInfoSync();
  systemDark = si && si.theme === 'dark';
} catch (e) { /* 老基础库没有 theme 字段，按日间处理 */ }
try {
  if (wx.onThemeChange) wx.onThemeChange((res) => {
    systemDark = res && res.theme === 'dark';
    notify();
  });
} catch (e) { /* 忽略 */ }

// 原生窗口 / 导航栏配色（v1.5.127）：
// app.json 的 @bgColor / @navBgColor 只跟随「系统」深浅色；用户在小程序里强制夜间（系统仍浅色）时，
// 切 tab 瞬间露出的原生窗口底仍是 theme.json 的浅色 → 闪一下白、晃眼。
// 这里按当前解析出的主题主动同步原生 chrome；窗口底色取与玻璃晕染底一致的基色。
const CHROME = {
  light: { navBg: '#ffffff', navText: '#000000', winBg: '#E9EEF8', textStyle: 'dark' },
  dark: { navBg: '#101828', navText: '#ffffff', winBg: '#0C1526', textStyle: 'light' }
};
// v1.5.135：page-meta 声明式配色 —— 目标页在 WebView 创建 / 首帧渲染之前的空白区域
// 由页面自身配置决定（root-background-color 就是「页面内容背景色」，专门用于空白部分与
// 切页/resize 动画期间的临时空闲区域）。wx.setBackgroundColor 只作用于当前页，切 tab 前
// 对新页无效，所以必须把这组属性直接绑到每个页面的 <page-meta> 上。
function pageChrome() {
  const c = isDark() ? CHROME.dark : CHROME.light;
  return { rootBg: c.winBg, winBg: c.winBg, bgText: c.textStyle };
}
function applyNativeChrome() {
  const c = isDark() ? CHROME.dark : CHROME.light;
  try {
    if (typeof wx.setNavigationBarColor === 'function') {
      wx.setNavigationBarColor({
        frontColor: c.navText,
        backgroundColor: c.navBg,
        animation: { duration: 0, timingFunc: 'linear' }
      });
    }
  } catch (e) { /* 老基础库 / 页面未就绪：静默 */ }
  try {
    if (typeof wx.setBackgroundColor === 'function') {
      wx.setBackgroundColor({
        backgroundColor: c.winBg,
        backgroundColorTop: c.winBg,
        backgroundColorBottom: c.winBg
      });
    }
  } catch (e) { /* 静默 */ }
  try {
    if (typeof wx.setBackgroundTextStyle === 'function') {
      wx.setBackgroundTextStyle({ textStyle: c.textStyle });
    }
  } catch (e) { /* 静默 */ }
}

let listeners = [];
function notify() {
  applyNativeChrome();
  const s = pageStyle();
  for (let i = 0; i < listeners.length; i++) {
    try { listeners[i](s); } catch (e) { /* 单个订阅方异常不影响其它 */ }
  }
}

// v1.8.21：外观默认「跟随系统」（恢复 v1.5.165 之前）。
//   没手动选过的用户：系统浅色即浅色、系统深色即深色；已手动选过日间/夜间/跟随系统的照旧尊重本机选择。
const DEFAULT_MODE = 'system';
function getMode() {
  try { return wx.getStorageSync(MODE_KEY) || DEFAULT_MODE; } catch (e) { return DEFAULT_MODE; }
}
function setMode(m) {
  try { wx.setStorageSync(MODE_KEY, m === 'dark' || m === 'light' ? m : 'system'); } catch (e) { /* 忽略 */ }
  notify();
}
const THEMES = ['default', 'christmas', 'newyear'];
// v1.8.86：★ 主题落盘逻辑修正 —— 以前「没选过」= 读不到 storage 时兜底 'christmas'（v1.5.120 圣诞默认）；
//   后来把兜底改成 'default' 只对「全新安装」生效，老用户 storage 里还是旧版写入的 'christmas'（v1.5.120 首次进入就会写），
//   所以改了默认值他们还是圣诞。现在改用一个「上次主题版本」标记：老数据（无标记）→ 一次性归零为通用并写 'default'；
//   用户在设置页「主动」选过主题后（setTheme 写 THEME_PICK_KEY）→ 尊重他的选择。
const THEME_PICK_KEY = 'ui.themePicked';
function normalizeTheme(t) {
  return (t === 'christmas' || t === 'newyear') ? t : 'default';
}
function getTheme() {
  try {
    const picked = wx.getStorageSync(THEME_PICK_KEY);
    const cur = normalizeTheme(wx.getStorageSync(THEME_KEY) || 'default');
    if (!picked) {
      // 老数据（v1.8.84 及以前）：没有「用户主动选过」的标记 → 统一回到通用，并记下标记（之后不再改）
      try { wx.setStorageSync(THEME_KEY, 'default'); wx.setStorageSync(THEME_PICK_KEY, '1'); } catch (eM) {}
      return 'default';
    }
    return cur;
  } catch (e) { return 'default'; }
}
function setTheme(t) {
  try { wx.setStorageSync(THEME_KEY, normalizeTheme(t)); wx.setStorageSync(THEME_PICK_KEY, '1'); } catch (e) { /* 忽略 */ }
  notify();
}
function isDark() {
  const m = getMode();
  if (m === 'dark') return true;
  if (m === 'light') return false;
  return systemDark;
}
function pageStyle() {
  const parts = [];
  parts.push(isDark() ? DARK_VARS : LIGHT_VARS); // 手动模式显式覆写；system 模式也写出当前解析值（跟随变化即时刷新）
  const _th = getTheme();
  if (_th === 'christmas') parts.push(XMAS_RING, XMAS_SNOW_CAP);
  // v1.8.84：2027 新年主题（羊年）——金边 + 金云纹卡顶 + 小羊/灯笼图形变量
  if (_th === 'newyear') parts.push(NEWYEAR_RING, NEWYEAR_CAP, NEWYEAR_SHEEP, NEWYEAR_LANTERN);
  return parts.join('; ') + ';';
}

// 页面包装器：注入 themeStyle + 订阅。页面 wxml 首行放 <page-meta page-style="{{themeStyle}}" />
function themeData() {
  const c = pageChrome();
  return {
    themeStyle: pageStyle(),
    // page-style 里再显式写一笔根背景色：root 节点在 WXSS 规则解析前就先有底色，不会露默认白底
    themePageStyle: pageStyle() + ' background-color: ' + c.rootBg + ';',
    themeRootBg: c.rootBg,
    themeWinBg: c.winBg,
    // v1.5.142：scroll-view 内置下拉刷新区域背景（原生层不吃 CSS 变量，
    // 不传会落回默认 #FFF——夜间下拉刷新会露一块纯白）；底色与转圈样式都跟随主题。
    themeRefresherBg: c.winBg,
    themeRefresherStyle: isDark() ? 'white' : 'black',
    themeBgText: c.bgText
  };
}
function themed(cfg) {
  // v1.5.127：初始 data 就写入当前主题变量（模块加载时求值）—— 页面首帧渲染即带暗色/日间变量，
  // 不再等 onLoad 里 setData 才生效（切 tab 首访某页时，晚这一拍就会先闪一帧浅色）。
  cfg.data = Object.assign(themeData(), cfg.data || {});
  const prevOnLoad = cfg.onLoad;
  cfg.onLoad = function () {
    this.setData(themeData());
    this._offTheme = onChange(() => this.setData(themeData()));
    applyNativeChrome();
    if (prevOnLoad) prevOnLoad.apply(this, arguments);
  };
  // 每次页面显示都同步一次原生导航栏/窗口底色（缓存页主题可能与当前模式已不一致）
  const prevOnShow = cfg.onShow;
  cfg.onShow = function () {
    applyNativeChrome();
    this.setData(themeData());
    if (prevOnShow) prevOnShow.apply(this, arguments);
  };
  const prevOnUnload = cfg.onUnload;
  cfg.onUnload = function () {
    if (this._offTheme) { this._offTheme(); this._offTheme = null; }
    if (prevOnUnload) prevOnUnload.apply(this, arguments);
  };
  return cfg;
}

function onChange(fn) {
  if (typeof fn !== 'function') return function () {};
  listeners.push(fn);
  return function () {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

module.exports = {
  getMode, setMode, getTheme, setTheme, normalizeTheme, THEMES, isDark,
  pageStyle, pageChrome, themed, onChange, applyNativeChrome
};
