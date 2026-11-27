/* admin-web/config.js —— 后台配置（唯一需要你改的文件）
 *
 * 填入 adminApi 云函数的 HTTP 触发地址（部署后在控制台「云函数 → adminApi → 触发器」
 * 或部署日志里能看到，形如）：
 *   https://<你的env>.service.tcloudbase.com/admin-api
 *   https://<你的env>.ap-shanghai.app.tcloudbase.com/admin-api
 * 把完整地址（含末尾 /admin-api）填到下面 API_ENDPOINT。
 *
 * ⚠️ 老版微信云开发没有「HTTP 访问服务」这个控制台入口，HTTP 触发是靠
 *    cloudfunctions/adminApi/config.json 里的 triggers 声明的（见该文件），
 *    重新部署 adminApi 后才会生效，部署完去函数详情的「触发器」里确认多了一条
 *   类型为 http 的触发，并复制它给的访问地址填到这里。
 *
 * 留空也能打开页面，但所有接口会明确报「尚未配置接口地址」，不会静默失败。
 * 也支持临时覆盖：index.html?api=https://xxx  （优先级最高，方便先试再固化）
 * 或在浏览器控制台执行 localStorage.setItem('zl_api_base', 'https://xxx')。
 *
 * 已实测可用的地址（2026-11-03 CLI 部署后探活确认）：
 *   https://cloudbase-d9gsgg7pqde507163.service.tcloudbase.com/admin-api
 */
window.ZL_API_BASE = 'https://cloudbase-d9gsgg7pqde507163.service.tcloudbase.com/admin-api';
