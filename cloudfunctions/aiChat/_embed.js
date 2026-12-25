// _embed.js —— v1.6.43：语义检索（embedding + 向量存库）轻量实现
//
// 目标：不改用任何智能体框架，只在云函数里直接调 embedding 接口，把向量存进云数据库 aiKnowledge 的
//   `emb` 字段；检索时用余弦相似度重排，替代原来纯关键词打分。
//
// 关键设计（不依赖云开发向量检索能力，纯普通字段即可）：
//   · embedding 接口必须是 OpenAI 兼容：POST {base}/embeddings  body {model, input:[...] }
//   · DeepSeek 不提供 embedding → 这里默认走「智谱 BigModel」或「阿里百炼 DashScope」，用户可在 AI 设置里配；
//   · key 复用规则（按优先级）：
//       1) config.doc('aiEmbedding') 里单独配置的 { provider, model, baseUrl, apiKey(密文) }（超管在 AI 设置里填）
//       2) 回退到平台模型 config.doc('aiModel') 的 key（通义/自定义/智谱 这几种 OpenAI 兼容接口的 key 通常通用）
//   · 向量维度固定请求 1024（text-embedding-v3/v4、embedding-3 都支持），失败自动降级为关键词检索；
//   · 关键词索引复用原 searchKnowledge 的打分，保证「语义没命中时还有关键词兜底」。
const https = require('https');
const http = require('http');
const _crypto = require('./_crypto');

const EMB_DOC = 'aiEmbedding';
const EMB_DIM = 1024;
const EMB_TIMEOUT = 15000;

// 各厂商 OpenAI 兼容 embedding 端点（2026-12 核对）
const EMB_PROVIDERS = {
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'embedding-3' },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'text-embedding-v3' },
  custom: { baseUrl: '', model: '' }
};

function baseUrlOf(cfg) {
  if (cfg && cfg.baseUrl) return String(cfg.baseUrl).replace(/\/+$/, '');
  return (EMB_PROVIDERS[cfg && cfg.provider] || EMB_PROVIDERS.qwen).baseUrl;
}

// 调一次 embeddings（单条或数组），返回 { vectors: number[][], usage }；失败抛错
function callEmbeddings(cfg, inputs) {
  const arr = Array.isArray(inputs) ? inputs : [inputs];
  if (!cfg || !cfg.apiKey) return Promise.reject(new Error('未配置 embedding API Key'));
  // v1.6.55：Token Plan（sk-sp-）套餐按官方口径不支持 Embedding，换地址也没用——直接给出明确引导
  if (String(cfg.apiKey).indexOf('sk-sp-') === 0) {
    return Promise.reject(new Error('Token Plan 套餐（sk-sp-）不支持 Embedding 向量接口。请改用百炼「按量付费」的 sk- Key（在百炼控制台开通，新用户有免费额度），接口地址保持 dashscope 即可；或不配语义检索，用关键词检索。'));
  }
  const model = cfg.model || (EMB_PROVIDERS[cfg.provider] || EMB_PROVIDERS.qwen).model;
  const base = baseUrlOf(cfg);
  if (!base) return Promise.reject(new Error('embedding 接口需要 baseUrl'));
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(base + '/embeddings'); } catch (e) { reject(new Error('embedding baseUrl 不合法')); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const body = JSON.stringify({ model: model, input: arr, dimensions: EMB_DIM, encoding_format: 'float' });
    const req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey, 'Content-Length': Buffer.byteLength(body) }
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) {}
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg = (j && j.error && (j.error.message || j.error.code)) || ('HTTP ' + res.statusCode);
          reject(new Error('embedding 接口错误：' + String(msg).slice(0, 160)));
          return;
        }
        const data = (j && Array.isArray(j.data)) ? j.data : [];
        const vectors = data.slice().sort(function (a, b) { return (a.index || 0) - (b.index || 0); }).map(function (d) { return d.embedding; });
        if (vectors.length !== arr.length || !vectors[0] || !vectors[0].length) { reject(new Error('embedding 返回为空')); return; }
        resolve({ vectors: vectors, usage: j.usage || null });
      });
    });
    req.setTimeout(EMB_TIMEOUT, function () { req.destroy(new Error('embedding 请求超时')); });
    req.on('error', function (e) { reject(e); });
    req.write(body);
    req.end();
  });
}

// 余弦相似度
function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

module.exports = { EMB_DOC, EMB_DIM, EMB_PROVIDERS, baseUrlOf, callEmbeddings, cosine, _crypto };
