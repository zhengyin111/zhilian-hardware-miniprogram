#!/usr/bin/env node
/* brandMeta 运行期夹具（v1.5.55）：get 时服务端换 LOGO 临时链接 + 回归保护。
 * mock wx-server-sdk 真跑 exports.main，验证：
 *  T1 get：cloud:// 换成 tempFileURL；https/空 logo 原样保留
 *  T2 换链整体抛异常 → 原样下发 fileID，不阻断（success:true）
 *  T3 换链部分失败（缺 tempFileURL）→ 失败项保留 fileID，成功项替换
 *  T4 文档不存在 → 空 items success（老行为不回归）
 *  T5 save：非管理员仍被拒（鉴权回归）
 *  T6 save：items 里的 logo 白名单校验仍在（cloud:///https 之外的值被清掉）
 */
const path = require('path');
const Module = require('module');

let S = { configDocs: {}, tempUrlResult: null, tempUrlThrows: false, userRole: null, whitelist: [] };

const fakeDB = {
  collection(name) {
    return {
      doc(id) {
        const key = name + '/' + id;
        return {
          get: () => {
            if (S.configDocs[key] === undefined) return Promise.reject(new Error('document.get:fail document not exists'));
            return Promise.resolve({ data: S.configDocs[key] });
          },
          set: ({ data }) => { S.configDocs[key] = JSON.parse(JSON.stringify(data)); return Promise.resolve({}); }
        };
      },
      where() {
        return {
          field() { return this; },
          get: () => Promise.resolve({ data: S.userRole ? [{ role: S.userRole }] : [] })
        };
      }
    };
  }
};

const fakeCloud = {
  DYNAMIC_CURRENT_ENV: Symbol('env'),
  init() {},
  database() { return fakeDB; },
  getWXContext: () => ({ OPENID: S.userRole === 'admin' ? 'openid-admin' : 'openid-x' }),
  getTempFileURL: ({ fileIdList }) => {
    if (S.tempUrlThrows) return Promise.reject(new Error('getTempFileURL:fail STORAGE_EXCEED_AUTHORITY'));
    return Promise.resolve({ fileList: (fileIdList || []).map(id => S.tempUrlResult[id] || { fileID: id }) });
  }
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === 'wx-server-sdk') return path.resolve(__dirname, 'wx-server-sdk-stub.js');
  return origResolve.call(this, request, parent, ...rest);
};
require('fs').writeFileSync(path.join(__dirname, 'wx-server-sdk-stub.js'), 'module.exports = require("./brandmeta-stub-loader").get();');
global.__brandmetaStub = fakeCloud;
require('fs').writeFileSync(path.join(__dirname, 'brandmeta-stub-loader.js'), 'module.exports = { get: () => global.__brandmetaStub };');

const main = require('../cloudfunctions/brandMeta/index.js').main;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + name); }
  else { fail++; console.log('  ✘ ' + name + (extra ? ' —— ' + JSON.stringify(extra) : '')); }
}

function reset(over) {
  S = Object.assign({ configDocs: {}, tempUrlResult: null, tempUrlThrows: false, userRole: null, whitelist: [] }, over || {});
}

(async function run() {
  // ── T1 get：cloud:// 换链，https/空 原样 ──
  reset({
    configDocs: { 'config/brands': { items: [
      { name: '锐捷', color: '#1D4ED8', intro: '网络设备', logo: 'cloud://env.a/logo/ruijie.png', logoW: 200, logoH: 80 },
      { name: '胜为', color: '#DC2626', intro: '光网布线', logo: 'https://cdn.example.com/shengwei.png', logoW: 200, logoH: 80 },
      { name: '力锐斯', color: '#16A34A', intro: 'UPS 电池', logo: '', logoW: 0, logoH: 0 }
    ], deleted: [] } },
    tempUrlResult: { 'cloud://env.a/logo/ruijie.png': { fileID: 'cloud://env.a/logo/ruijie.png', tempFileURL: 'https://tmp.example.com/ruijie-sign', status: 0 } }
  });
  const r1 = await main({ action: 'get' });
  ok('T1 success', r1.success === true);
  ok('T1 cloud:// 已换成临时链接', r1.items[0].logo === 'https://tmp.example.com/ruijie-sign', r1.items[0].logo);
  ok('T1 https logo 原样保留', r1.items[1].logo === 'https://cdn.example.com/shengwei.png', r1.items[1].logo);
  ok('T1 空 logo 仍为空', r1.items[2].logo === '');
  ok('T1 其余字段不被换链破坏', r1.items[0].name === '锐捷' && r1.items[0].intro === '网络设备' && r1.items[0].logoW === 200);

  // ── T2 换链整体抛异常 → 原样下发，不阻断 ──
  reset({
    configDocs: { 'config/brands': { items: [{ name: '锐捷', color: '#1D4ED8', intro: '', logo: 'cloud://env.a/logo/ruijie.png', logoW: 200, logoH: 80 }], deleted: [] } },
    tempUrlThrows: true
  });
  const r2 = await main({ action: 'get' });
  ok('T2 换链异常不阻断（success:true）', r2.success === true && r2.items.length === 1);
  ok('T2 失败项保留原 fileID', r2.items[0].logo === 'cloud://env.a/logo/ruijie.png', r2.items[0].logo);

  // ── T3 换链部分失败 → 失败项保留 fileID ──
  reset({
    configDocs: { 'config/brands': { items: [
      { name: 'A', color: '#111111', intro: '', logo: 'cloud://env.a/ok.png', logoW: 1, logoH: 1 },
      { name: 'B', color: '#222222', intro: '', logo: 'cloud://env.a/gone.png', logoW: 1, logoH: 1 }
    ], deleted: [] } },
    tempUrlResult: { 'cloud://env.a/ok.png': { fileID: 'cloud://env.a/ok.png', tempFileURL: 'https://tmp/ok', status: 0 },
                     'cloud://env.a/gone.png': { fileID: 'cloud://env.a/gone.png', status: -1, errMsg: 'STORAGE_EXCEED_AUTHORITY' } }
  });
  const r3 = await main({ action: 'get' });
  ok('T3 成功项替换为临时链接', r3.items[0].logo === 'https://tmp/ok', r3.items[0].logo);
  ok('T3 失败项保留 fileID（前端直显兜底）', r3.items[1].logo === 'cloud://env.a/gone.png', r3.items[1].logo);

  // ── T4 文档不存在 → 老行为：空 items success ──
  reset({});
  const r4 = await main({ action: 'get' });
  ok('T4 文档不存在返回空而非抛错', r4.success === true && Array.isArray(r4.items) && r4.items.length === 0);

  // ── T5 save 鉴权回归：非管理员拒绝 ──
  reset({ userRole: null });
  const r5 = await main({ action: 'save', items: [] });
  ok('T5 非管理员 save 被拒', r5.success === false, r5);

  // ── T6 save logo 白名单仍在 ──
  reset({ userRole: 'admin' });
  const r6 = await main({ action: 'save', items: [
    { name: 'A', color: '#336699', intro: 'x', logo: 'javascript:alert(1)' },
    { name: 'B', color: '#336699', intro: 'x', logo: 'cloud://env.a/b.png' }
  ] });
  ok('T6 save 成功', r6.success === true, r6);
  const saved = S.configDocs['config/brands'].items;
  ok('T6 非法 logo 被清空', saved.find(m => m.name === 'A').logo === '', saved.find(m => m.name === 'A'));
  ok('T6 合法 cloud:// 保留', saved.find(m => m.name === 'B').logo === 'cloud://env.a/b.png');

  console.log('───────────────');
  console.log('断言：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('夹具异常：', e); process.exit(1); });
