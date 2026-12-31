#!/usr/bin/env node
// 排查云函数共享模块「调用方用到但导出对象没有」的方法（v1.8.143 同类 bug 全面扫描）
// 用法：node Claw/check-module-methods.js
// 覆盖：module.exports = {...} / module.exports.foo = / exports.foo = / 工厂 createXxx 返回对象
const fs = require('fs');
const path = require('path');
const ROOT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..');
const CF = path.join(ROOT, 'cloudfunctions');

let bad = 0;
function report(fn, mod, alias, key, where) {
  bad++;
  console.log('✗ [' + fn + '] ' + alias + '.' + key + ' 未在 ' + mod + ' 导出/工厂对象中发现  (' + where + ')');
}
function read(p) { return fs.readFileSync(p, 'utf8'); }
// 去掉字符串字面量与注释，避免把文件名/示例当调用
function stripLiterals(src) {
  let out = '', i = 0, n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i++; break; }
        if (q !== '`' && src[i] === '\n') { break; }
        i++;
      }
      out += ' ';
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; out += ' '; continue; }
    out += c; i++;
  }
  return out;
}

function collectKeys(body, keys) {
  // 先剥离整行注释（v1.8.143 修复经验：键前有注释行会吞掉该键）
  const cleaned = body.split('\n').filter(function (l) { return !/^\s*\/\//.test(l); }).join('\n');
  let depth = 0, cur = '';
  const pairs = [];
  // 字符串感知：字符串字面量里的 {}(), 不参与深度/切分（workbuddy_pack.js 是巨型 JSON，
  // content 字符串里全是引号和大括号，不跳过会把解析带偏）
  let sq = null; // 当前所在字符串的引号
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (sq) {
      if (ch === '\\') { i++; continue; }
      if (ch === sq) sq = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      // 深度 0 且前面只有空白 → 这是「带引号的键名」（workbuddy_pack.js 是 JSON 风格 {"packId":...}）
      // 把字符串内容收进 cur 作为键候选；否则按普通字符串值跳过
      if (!depth && cur.trim() === '') {
        let j = i + 1, content = '';
        while (j < cleaned.length) {
          if (cleaned[j] === '\\') { content += cleaned[j] + cleaned[j + 1]; j += 2; continue; }
          if (cleaned[j] === ch) break;
          content += cleaned[j]; j++;
        }
        cur = content; i = j; continue;
      }
      sq = ch; continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') { depth++; if (depth === 1) { pairs.push(cur); cur = ''; continue; } }
    else if (ch === '}' || ch === ')' || ch === ']') { depth--; if (!depth) { cur = ''; continue; } }
    else if (ch === ',' && !depth) { pairs.push(cur); cur = ''; continue; }
    if (!depth) cur += ch;
  }
  pairs.push(cur);
  pairs.forEach(function (p) {
    // key: value 或 ES6 简写 key（_embed.js 用 { EMB_DOC, callEmbeddings } 简写导出）
    const m = p.match(/^\s*['"]?([A-Za-z_$][\w$]*)['"]?\s*(?::|$)/);
    if (m && p.trim()) keys.add(m[1]);
  });
}

function exportKeys(src) {
  const keys = new Set();
  // 1) module.exports = { ... }
  const m = src.match(/module\.exports\s*=\s*\{/);
  if (m) {
    let i = m.index + m[0].length, depth = 1, out = '';
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (!depth) break; }
      out += ch; i++;
    }
    collectKeys(out, keys);
  }
  // 2) exports.foo = ... / module.exports.foo = ...
  (stripLiterals(src).match(/(?:^|\n)\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g) || []).forEach(function (s) {
    const mm = s.match(/exports\.([A-Za-z_$][\w$]*)\s*=/);
    if (mm) keys.add(mm[1]);
  });
  return keys;
}

function factoryReturnKeys(src, fnName) {
  const keys = new Set();
  const patterns = [
    new RegExp(fnName + '\\s*:\\s*function\\s*\\([^)]*\\)\\s*\\{[\\s\\S]{0,4000}?return\\s*\\{'),
    new RegExp('function\\s+' + fnName + '\\s*\\([^)]*\\)\\s*\\{[\\s\\S]{0,4000}?return\\s*\\{')
  ];
  for (const re of patterns) {
    const m = src.match(re);
    if (!m) continue;
    let i = m.index + m[0].length, depth = 1, out = '';
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (!depth) break; }
      out += ch; i++;
    }
    collectKeys(out, keys);
    return keys;
  }
  return keys;
}

const fns = fs.readdirSync(CF).filter(function (d) {
  return fs.statSync(path.join(CF, d)).isDirectory() && d !== 'node_modules';
});

fns.forEach(function (fn) {
  const dir = path.join(CF, fn);
  const files = fs.readdirSync(dir).filter(function (f) { return f.endsWith('.js'); });
  const srcByFile = {};
  files.forEach(function (f) { srcByFile[f] = read(path.join(dir, f)); });

  files.forEach(function (f) {
    const src = srcByFile[f];
    const stripped = stripLiterals(src);
    // 本文件声明的相对 require 别名 —— ⚠️ 别名发现必须用「原始源码」：
    //   去字符串后 './_xxx' 路径被抹掉，require 根本匹配不到（v1.8.143 自测抓出的假阴性）。
    const aliases = {}; // alias -> { file, keys, factoryKeys }
    (src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]\.\/([\w.-]+)['"]\s*\)/g)).forEach(function (r) {
      const alias = r[1], target = r[2];
      const tf = target.endsWith('.js') ? target : target + '.js';
      const tp = path.join(dir, tf);
      if (!fs.existsSync(tp) || tf === f) return;
      const msrc = read(tp);
      const ek = exportKeys(msrc);
      const fkAll = new Set();
      ek.forEach(function (k) {
        if (/^(create|make|build|new)[A-Z]/.test(k)) factoryReturnKeys(msrc, k).forEach(function (x) { fkAll.add(x); });
      });
      aliases[alias] = { file: tf, keys: ek, factoryKeys: fkAll };
    });
    // 本文件里的「require('./x').createY() 内联工厂」别名 —— 同样用原始源码发现
    (src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]\.\/([\w.-]+)['"]\s*\)\.(create[A-Z][A-Za-z]*)\s*\(/g)).forEach(function (r) {
      const alias = r[1], target = r[2].endsWith('.js') ? r[2] : r[2] + '.js';
      const tp = path.join(dir, target);
      if (!fs.existsSync(tp)) return;
      const fk = factoryReturnKeys(read(tp), r[3]);
      aliases[alias] = { file: target + '::' + r[3] + '()', keys: new Set(), factoryKeys: fk };
    });
    // 扫本文件里的 alias.key 用法 —— 直接扫原始源码（stripLiterals 会被源码里的正则字面量
    // 带偏，把正常代码当字符串吃掉 → 漏报；v1.8.143 自测实证）。噪声过滤：
    //   ① key === 'js'：require('./x.js') 路径字符串里的「别名.js」
    //   ② 别名前一个字符是 '/'：require 路径里出现的别名
    Object.keys(aliases).forEach(function (alias) {
      const m = aliases[alias];
      (src.match(new RegExp('\\b' + alias + '\\.([A-Za-z_$][\\w$]*)', 'g')) || []).forEach(function (u, idx, arr) {
        const key = u.slice(alias.length + 1);
        if (key === 'js') return;
        const at = src.indexOf(u);
        if (at > 0 && (src[at - 1] === '/' || src[at - 1] === '.')) return; // './_x' 路径或相对引用
        if (m.keys.has(key) || m.factoryKeys.has(key)) return;
        report(fn, m.file, alias, key, f);
      });
    });
  });
});

console.log(bad ? ('\n发现 ' + bad + ' 处疑似漏方法（人工甄别后修复）') : '\n✓ 未发现「调用方用到但导出对象没有」的漏方法');
process.exitCode = bad ? 1 : 0;
