// cloudfunctions/aiConfig/_crypto.js
// apiKey 轻量加密（AES-256-CBC）。密钥来自云函数环境变量 AI_KEY_SECRET；
// 未配置时退化为「base64 + 盐」的混淆（不比明文强多少）并在部署时提示配置。
const crypto = require('crypto');

function secret() {
  return process.env.AI_KEY_SECRET || 'zhilian-ai-key-2026';
}

function keyBuf() {
  return crypto.createHash('sha256').update(String(secret())).digest();
}

exports.encrypt = function (plain) {
  const text = String(plain == null ? '' : plain);
  if (!text) return '';
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf(), iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return 'v1:' + iv.toString('hex') + ':' + enc.toString('hex');
};

exports.decrypt = function (enc) {
  const s = String(enc == null ? '' : enc);
  if (!s) return '';
  if (s.indexOf('v1:') !== 0) return s; // 老数据/明文兜底
  const parts = s.split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuf(), iv);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch (e) { return ''; }
};
