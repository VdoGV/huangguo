'use strict';
/**
 * 黄果短剧 · 通用猫源（猫爪 / CatVodSpiderios 插件格式）
 *
 * 用法：
 *   1. 本文件是一个独立 CommonJS 模块，导出 start(config) / stop()，与参考猫源同款外壳。
 *   2. 客户端 require 本文件后调用 start(config)；会起一个本地 HTTP 服务，按猫爪协议暴露：
 *        POST /spider/nodejs_huangguo/3/{init,home,homeVod,category,detail,play,search}
 *        POST /spider/nodejs_huangguo/{...同上}
 *        GET  /spider/nodejs_huangguo/3/test
 *        GET  /config | /full-config | /health | /check
 *        GET  /imageProxy?url=&cache=&customHeaders=   （通用图片代理）
 *        GET  /hgimg?url=                              （黄果加密封面解码出图）
 *   3. 站点可在 config.huangguo 里配：
 *        { "huangguo": { "url": "https://huangguoai.com", "cookie": "", "timeout": 15 } }
 *      url 留空默认 https://huangguoai.com；cookie 可选；timeout 为单次请求秒数（5~30）。
 *   4. 端口取 DEV_HTTP_PORT / PORT，默认 9988；被占用时自动顺延。
 *
 * 说明：列表/分类/专题/题材走站点公开接口；搜索与播放走站点加密会话（ECDH P-256 + AES-256-GCM，
 * 同参数握手：dx150-edge-v1）；封面图是 AES-128-CBC 密文，由本源的 /hgimg 解码后吐图。
 */

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const DEFAULT_SITE = 'https://d2f1636icqru0f.cloudfront.net';
const PUBLISHER_JS_LIST = [
  'https://huang-guo.pages.dev/publish.js',
  'https://huangguoai.pages.dev/publish.js',
];
// 官方历次发布过的镜像，跨多个 CDN/IP 段内置，避免发布页不可达时可选项过少
const FALLBACK_ORIGINS = [
  DEFAULT_SITE,
  'https://d2prlw64zv3q3a.cloudfront.net',
  'https://huangguodrama.io',
  'https://thu.urmzmurai.cc',
  'https://pku.neczdwfwj.cc',
  'https://thu.yvpasnlo.cc',
  'https://pku.yixwiihcd.cc',
  'https://fdu.urmzmurai.cc',
  'https://sjtu.neczdwfwj.cc',
  'https://zju.yvpasnlo.cc',
  'https://nju.yixwiihcd.cc',
  'https://fdu.yvpasnlo.cc',
  'https://sjtu.urmzmurai.cc',
  'https://zju.neczdwfwj.cc',
  'https://nju.yvpasnlo.cc',
  'https://xmu.yixwiihcd.cc',
  'https://sysu.urmzmurai.cc',
  'https://whu.neczdwfwj.cc',
];
const HG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HG_KEY = 'huangguo';
const HG_NAME = '黄果|短剧';
const HG_TYPE = 3;
const HG_SITE_KEY = 'nodejs_' + HG_KEY;

const COVER_PROTOCOL_PATH = '/static/web/js/plugins/crypto-image-protocol.js';
const COVER_PROTOCOL_FALLBACK = { decryptKey: 'f5d965df75336270', decryptIV: '97b60394abc2fbe1' };
// 目录里仍然挂着、但接口已返回「内容已下线」的栏目
const DEAD_ROUTES = new Set(['ai-mogai', 'ai-huanlian']);
// 栏目 route -> 兼容别名（和 WeBox 版保持一致）
const ROUTE_ALIASES = { 'ai-duanju': 'drama', 'ai-manju': 'comic' };

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function text(v, max = 1024) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
}

function toPage(v) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 9999);
}

function emptyPage(page, msg) {
  const out = { page, pagecount: page, list: [] };
  if (msg) out.msg = String(msg).slice(0, 300);
  return out;
}

function errText(e) {
  return String((e && e.message) || e || 'unknown error').slice(0, 300);
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function resolveUrl(raw, base) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s
    .replace(/\\u0026/gi, '&')
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&');
  if (/^https?%3a%2f%2f/i.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch (_) {
      return '';
    }
  }
  if (!s || /^(?:data|javascript|blob):/i.test(s)) return '';
  try {
    const u = new URL(s, base || DEFAULT_SITE);
    return /^https?:$/i.test(u.protocol) ? u.toString() : '';
  } catch (_) {
    return '';
  }
}

function mimeOf(url) {
  const ext = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(String(url || ''))?.[1]?.toLowerCase();
  const map = {
    m3u8: 'application/vnd.apple.mpegurl',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    flv: 'video/x-flv',
  };
  return map[ext] || '';
}

function baseUrlOf(ctx) {
  const h = (ctx && ctx.headers) || {};
  const proto = String(h['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim() || ('127.0.0.1:' + ((ctx && ctx.serverPort) || 9988));
  return proto + '://' + host;
}

/* ------------------------------------------------------------------ */
/* HTTP 请求                                                           */
/* ------------------------------------------------------------------ */

function rawRequest(method, url, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return reject(new Error('非法地址: ' + url));
    }
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) return reject(new Error('不支持的协议: ' + u.protocol));

    const headers = Object.assign(
      { 'User-Agent': HG_UA, 'Accept-Encoding': 'gzip, deflate', Accept: '*/*' },
      o.headers || {}
    );
    const body = o.body == null ? null : Buffer.isBuffer(o.body) ? o.body : Buffer.from(String(o.body), 'utf8');
    if (body) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = body.length;
    }

    const limitMs = Math.max(1000, Number(o.timeoutMs) || 15000);
    // 硬超时兜底：Node 的 timeout 只计 socket 空闲，DNS 解析卡住时不会触发
    const hardTimer = setTimeout(() => req.destroy(new Error('请求超时')), limitMs + 1500);
    const req = lib.request(
      u,
      { method: method || 'GET', headers, timeout: limitMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(hardTimer);
          let buf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
            else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
            else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          } catch (_) {}
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            buffer: buf,
            text: () => buf.toString('utf8'),
          });
        });
        res.on('error', (e) => { clearTimeout(hardTimer); reject(e); });
        res.on('aborted', () => { clearTimeout(hardTimer); reject(new Error('响应中断')); });
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => { clearTimeout(hardTimer); reject(e); });
    if (body) req.write(body);
    req.end();
  });
}

async function httpFetch(method, url, opts) {
  let current = url;
  let m = method || 'GET';
  for (let i = 0; i < 5; i++) {
    const res = await rawRequest(m, current, opts);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      try {
        current = new URL(res.headers.location, current).toString();
      } catch (_) {
        return res;
      }
      if (res.status === 303) m = 'GET';
      continue;
    }
    return res;
  }
  throw new Error('重定向过多');
}

/* ------------------------------------------------------------------ */
/* 加密会话（ECDH P-256 + AES-256-GCM）                                */
/* ------------------------------------------------------------------ */

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromB64url(s) {
  return Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function deriveKey(sharedHex, saltHex, info) {
  const inner = hmacSha256(Buffer.from(saltHex, 'hex'), Buffer.from(sharedHex, 'hex'));
  return hmacSha256(inner, Buffer.concat([Buffer.from(info, 'utf8'), Buffer.from([1])])).toString('hex');
}

function gcmEncrypt(keyHex, ivHex, aad, plaintext) {
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(ivHex, 'hex'));
  c.setAAD(Buffer.from(aad, 'utf8'));
  const out = Buffer.concat([c.update(Buffer.from(plaintext, 'utf8')), c.final()]);
  return Buffer.concat([out, c.getAuthTag()]);
}

function gcmDecrypt(keyHex, ivHex, aad, data) {
  const buf = Buffer.from(data);
  if (buf.length < 16) throw new Error('密文不完整');
  const tag = buf.subarray(buf.length - 16);
  const body = buf.subarray(0, buf.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(ivHex, 'hex'));
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString('utf8');
}

function businessData(json) {
  if (!json || typeof json !== 'object' || ![1, 200].includes(Number(json.status != null ? json.status : json.code))) {
    const status = Number(json && (json.status != null ? json.status : json.code));
    const reason = text(json && (json.msg || json.message), 250).replace(/https?:\/\/\S+/g, '[地址]');
    const e = new Error(reason || '站点接口返回失败状态');
    e.station = status;
    throw e;
  }
  if (!json.data || typeof json.data !== 'object') throw new Error('站点接口缺少数据');
  return json.data;
}

class HgClient {
  constructor(opts) {
    this.site = opts.site || DEFAULT_SITE;
    this.cookie = opts.cookie || '';
    this.timeoutMs = opts.timeoutMs || 15000;
    this.sessions = new Map();
    this.coverProtocol = null;
    this.publicEnvelope = null;
    this.custom = Boolean(opts.custom);
    this.onOrigin = typeof opts.onOrigin === 'function' ? opts.onOrigin : null;
    this.origins = null;
    this.probing = null;
    this.lastError = '';
  }

  async loadOrigins() {
    const out = FALLBACK_ORIGINS.slice();
    const readPub = async (url) => {
      const r = await httpFetch('GET', url, {
        headers: { 'User-Agent': HG_UA },
        timeoutMs: 3500,
      });
      if (r.status < 200 || r.status >= 300) return;
      const list = (name) => {
        const m = r.text.match(new RegExp('\\b(?:var|let|const)\\s+' + name + '\\s*=\\s*\\[([^\\]]*)\\]'));
        if (!m) return [];
        const clean = m[1].replace(/^\s*\/\/[^\n]*/gm, '');
        return [...new Set((clean.match(/["'][^"'\r\n]+["']/g) || []).map((v) => v.slice(1, -1).replace(/\/+$/, '').toLowerCase()))];
      };
      const prefixes = list('subdomains');
      const domains = list('urls');
      const speed = list('highSpeedUrls');
      for (const s of speed) if (/^https:\/\//i.test(s)) out.unshift(s);
      for (let i = 0; i < domains.length * 4 && i < 16; i++) {
        const p = prefixes[i % prefixes.length];
        const d = domains[i % domains.length];
        if (p && d) out.push('https://' + p + '.' + d);
      }
    };
    await Promise.all(PUBLISHER_JS_LIST.map((u) => readPub(u).catch(() => {})));
    return [...new Set(out)].slice(0, 24);
  }

  async originWorks(origin) {
    try {
      const r = await httpFetch('GET', origin + '/api/videos?page=1&size=1', {
        headers: Object.assign(this.headers(), { Referer: origin + '/', Origin: origin, Accept: 'application/json' }),
        timeoutMs: 3500,
      });
      if (r.status < 200 || r.status >= 300) return false;
      const json = JSON.parse(r.text());
      return [1, 200].includes(Number(json.status)) && Boolean(json.data && Array.isArray(json.data.items));
    } catch (_) {
      return false;
    }
  }

  async ensureOrigin() {
    if (this.custom || this.origins) return;
    if (this.probing) return this.probing;
    this.probing = (async () => {
      const list = [...new Set([this.site].concat(await this.loadOrigins()))];
      const probeBatch = async (batch) => {
        const results = await Promise.all(batch.map((origin) => this.originWorks(origin).then((ok) => (ok ? origin : null))));
        return results.find(Boolean) || null;
      };
      let picked = null;
      let tried = 0;
      for (let i = 0; i < list.length && i < 24; i += 12) {
        const batch = list.slice(i, i + 12);
        tried += batch.length;
        picked = await probeBatch(batch);
        if (picked) break;
      }
      this.triedCount = tried;
      if (picked) {
        this.site = picked;
        this.origins = list;
        this.lastError = '';
        if (this.onOrigin) this.onOrigin(picked);
      } else {
        this.lastError = '所有线路均不可达（已试 ' + tried + ' 条）';
      }
    })();
    try {
      await this.probing;
    } finally {
      this.probing = null;
    }
  }

  headers(extra) {
    const h = Object.assign({ 'User-Agent': HG_UA, Referer: this.site + '/', Origin: this.site }, extra || {});
    if (this.cookie) h.Cookie = this.cookie;
    return h;
  }

  async request(method, pathOrUrl, opts) {
    const o = opts || {};
    await this.ensureOrigin();
    let body = null;
    if (o.json !== undefined) {
      body = JSON.stringify(o.json);
    }
    const fullUrl = (site) => /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : site + pathOrUrl;
    const doFetch = (site) => {
      const headers = this.headers(o.headers);
      if (o.json !== undefined) headers['Content-Type'] = 'application/json';
      return httpFetch(method, fullUrl(site), { headers, body, timeoutMs: o.timeoutMs || this.timeoutMs });
    };
    try {
      return await doFetch(this.site);
    } catch (e) {
      if (!this.custom && this.origins && this.origins.length > 1 && /timeout|timed out|超时|ECONN|socket/i.test(String(e && e.message))) {
        const idx = this.origins.indexOf(this.site);
        const rest = this.origins.slice(idx + 1).concat(this.origins.slice(0, idx));
        for (const origin of rest) {
          if (origin === this.site) continue;
          if (!(await this.originWorks(origin))) continue;
          this.site = origin;
          if (this.onOrigin) this.onOrigin(origin);
          try {
            return await doFetch(origin);
          } catch (_) {}
        }
      }
      const msg = /timeout|timed out|超时/i.test(String(e && e.message)) ? '站点请求超时，请稍后重试' : '无法连接站点，请检查网络或节点';
      this.lastError = msg;
      throw new Error(msg);
    }
  }

  ensureOk(res) {
    if (res.status >= 200 && res.status < 300) return res;
    const code =
      res.status === 429 ? 'RATE_LIMITED' : res.status === 401 || res.status === 403 ? 'AUTH_REQUIRED' : res.status === 404 ? 'NOT_FOUND' : 'NETWORK';
    const e = new Error(
      res.status === 429
        ? '站点请求受限，请稍后重试'
        : res.status === 401 || res.status === 403
        ? '站点拒绝访问，请检查访问条件或登录状态'
        : '站点接口请求失败（HTTP ' + res.status + '）'
    );
    e.code = code;
    throw e;
  }

  async publicGet(path) {
    const tryEnvelope = async (env) => {
      const headers = env === '/api/public/request'
        ? { 'X-HG-Public-JSON': '1', Accept: 'application/json' }
        : { Accept: 'application/json' };
      const res = await this.request('POST', env, {
        headers,
        json: { method: 'GET', path, body: '', content_type: '' },
      });
      this.ensureOk(res);
      let json;
      try {
        json = JSON.parse(res.text());
      } catch (_) {
        throw new Error('站点接口未返回有效 JSON');
      }
      return { data: businessData(json), env };
    };
    if (this.publicEnvelope) return (await tryEnvelope(this.publicEnvelope)).data;
    try {
      const out = await tryEnvelope('/api/public/request');
      this.publicEnvelope = out.env;
      return out.data;
    } catch (e) {
      // 旧信封路径失效（404/业务拒绝/非 JSON）时自动切换到站点现行 /api/edge/request
      if (!/HTTP [45]\d\d|返回失败状态|缺少数据|有效 JSON/.test(String(e && e.message))) throw e;
      const out = await tryEnvelope('/api/edge/request');
      this.publicEnvelope = out.env;
      return out.data;
    }
  }

  async openSession(scope) {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const res = await this.request('POST', '/api/' + scope + '/request', {
      json: { v: 1, type: 'hello', client_pub: b64url(ecdh.getPublicKey()) },
    });
    this.ensureOk(res);
    let hello;
    try {
      hello = JSON.parse(res.text());
    } catch (_) {
      throw new Error('站点加密会话响应无效');
    }
    if (
      !hello ||
      hello.v !== 1 ||
      hello.type !== 'hello' ||
      typeof hello.kid !== 'string' ||
      typeof hello.sid !== 'string' ||
      typeof hello.site !== 'string' ||
      !Number.isSafeInteger(hello.server_time) ||
      !Number.isSafeInteger(hello.expires_at) ||
      hello.expires_at <= hello.server_time ||
      hello.expires_at - hello.server_time > 600
    ) {
      throw new Error('站点加密会话响应无效');
    }
    let sharedHex, saltHex;
    try {
      const serverPub = fromB64url(hello.server_pub);
      const salt = fromB64url(hello.salt);
      if (serverPub.length !== 65 || serverPub[0] !== 4 || salt.length !== 32) throw new Error('bad handshake');
      sharedHex = ecdh.computeSecret(serverPub).toString('hex');
      saltHex = salt.toString('hex');
      if (!/^[0-9a-f]{64}$/i.test(sharedHex)) throw new Error('bad shared');
    } catch (_) {
      throw new Error('无法建立站点加密会话');
    }
    const info = ['dx150-edge-v1', scope, hello.site, hello.kid, hello.sid].join('\n');
    const local = Math.floor(Date.now() / 1000);
    return {
      scope,
      kid: hello.kid,
      sid: hello.sid,
      info,
      seq: 0,
      skew: hello.server_time - local,
      expires: local + (hello.expires_at - hello.server_time) - 5,
      requestKey: deriveKey(sharedHex, saltHex, info + '\nreq'),
      responseKey: deriveKey(sharedHex, saltHex, info + '\nres'),
    };
  }

  async encryptedCall(scope, request, renewed) {
    if (scope !== 'playback' && scope !== 'dynamic') throw new Error('不支持的站点接口范围');
    const mapKey = this.site + '|' + this.cookie + '|' + scope;
    let s = this.sessions.get(mapKey);
    const now = Math.floor(Date.now() / 1000);
    if (!s || s.expires <= now + 5 || s.seq >= 16384) {
      s = await this.openSession(scope);
      if (this.sessions.size >= 4) this.sessions.delete(this.sessions.keys().next().value);
      this.sessions.set(mapKey, s);
    }
    const seq = ++s.seq;
    const ts = Math.floor(Date.now() / 1000) + s.skew;
    const ivHex = '0'.repeat(16) + seq.toString(16).padStart(8, '0');
    const aadOf = (d) => [s.info, d, seq, ts].join('\n');
    const ciphertext = b64url(gcmEncrypt(s.requestKey, ivHex, aadOf('req'), JSON.stringify({ request })));
    const res = await this.request('POST', '/api/' + scope + '/request', {
      json: { v: 1, type: 'call', kid: s.kid, sid: s.sid, seq, ts, ciphertext },
    });

    if (res.status === 400) {
      let j = null;
      try {
        j = JSON.parse(res.text());
      } catch (_) {}
      if (j && j.error === 'session_expired') {
        this.sessions.delete(mapKey);
        if (!renewed) return this.encryptedCall(scope, request, true);
        throw new Error('站点接口会话已失效，请稍后重试');
      }
    }
    this.ensureOk(res);

    let result;
    try {
      result = JSON.parse(res.text());
    } catch (_) {
      throw new Error('站点接口未返回有效 JSON');
    }
    if (
      !result ||
      result.v !== 1 ||
      result.type !== 'result' ||
      result.sid !== s.sid ||
      result.kid !== s.kid ||
      result.seq !== seq ||
      result.ts !== ts
    ) {
      this.sessions.delete(mapKey);
      throw new Error('站点加密响应与本次请求不匹配');
    }
    let inner;
    try {
      inner = JSON.parse(gcmDecrypt(s.responseKey, ivHex, aadOf('res'), fromB64url(result.ciphertext)));
    } catch (_) {
      this.sessions.delete(mapKey);
      throw new Error('站点响应认证或解密失败');
    }
    if (!Number.isInteger(inner.status) || inner.status < 200 || inner.status > 599) {
      throw new Error('站点响应状态无效');
    }
    if (inner.status < 200 || inner.status >= 300) {
      const e = new Error('站点接口请求失败（HTTP ' + inner.status + '）');
      e.code = inner.status === 429 ? 'RATE_LIMITED' : inner.status === 401 || inner.status === 403 ? 'AUTH_REQUIRED' : 'NETWORK';
      throw e;
    }
    let bodyJson;
    try {
      bodyJson = JSON.parse(Buffer.from(String(inner.body || ''), 'base64').toString('utf8'));
    } catch (_) {
      throw new Error('站点响应正文无效');
    }
    return businessData(bodyJson);
  }

  /** 封面解密协议（站点公开的 CryptoImageProtocol，带 5 分钟缓存） */
  async imageProtocol() {
    const now = Date.now();
    if (this.coverProtocol && this.coverProtocol.expires > now) return this.coverProtocol.promise;
    const entry = { expires: now + 5 * 60 * 1000, promise: null };
    entry.promise = (async () => {
      const res = await this.request('GET', COVER_PROTOCOL_PATH);
      if (res.status !== 200) return null;
      const m = /CryptoImageProtocol\s*=\s*Object\.freeze\(\s*(\{[^{}]{1,4096}\})\s*\)/.exec(res.text());
      let proto = null;
      try {
        proto = JSON.parse(m ? m[1] : 'null');
      } catch (_) {}
      if (!proto || proto.decryptEnabled !== true) return null;
      const keyText = String(proto.decryptKey || '');
      const ivText = String(proto.decryptIV || '');
      if (Buffer.byteLength(keyText, 'utf8') !== 16 || Buffer.byteLength(ivText, 'utf8') !== 16) return null;
      return {
        keyHex: Buffer.from(keyText, 'utf8').toString('hex'),
        ivHex: Buffer.from(ivText, 'utf8').toString('hex'),
      };
    })();
    this.coverProtocol = entry;
    try {
      return await entry.promise;
    } catch (e) {
      if (this.coverProtocol === entry) this.coverProtocol = null;
      throw e;
    }
  }
}

function decryptCover(buf, proto) {
  const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(proto.keyHex, 'hex'), Buffer.from(proto.ivHex, 'hex'));
  d.setAutoPadding(false);
  return Buffer.concat([d.update(buf), d.final()]);
}

function detectImageMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return '';
}

/* ------------------------------------------------------------------ */
/* 站点数据结构                                                        */
/* ------------------------------------------------------------------ */

function episodeUrl(id, ep) {
  return '/video/' + id + '/' + (ep > 1 ? 'ep-' + ep + '/' : '');
}

function episodePath(raw, site) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.origin !== new URL(site).origin) return null;
      s = u.pathname;
    } catch (_) {
      return null;
    }
  }
  const path = s.split(/[?#]/)[0];
  const m = /^\/video\/([1-9]\d{0,18})\/(?:ep-([1-9]\d{0,3})\/)?$/.exec(path);
  if (!m) return null;
  return { video: m[1], ep: Number(m[2] || 1), path: m[0] };
}

function isEncryptedCover(url, site) {
  if (!url) return false;
  const rest = url.slice(url.indexOf('://') + 3);
  const path = rest.replace(/^[^/]+/, '').split(/[?#]/)[0];
  if (/^\/static\//i.test(path)) return false;
  if (!/\.(?:jpe?g|png|bmp|webp)$/i.test(path)) return false;
  if (url.startsWith(site + '/') && path === '/apple-touch-icon.png') return false;
  return true;
}

function coverUrl(raw, site, hostBase) {
  const url = resolveUrl(raw, site);
  if (!url) return '';
  if (!isEncryptedCover(url, site)) return url;
  return hostBase + '/hgimg?url=' + encodeURIComponent(url);
}

function videoRows(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  if (value && value.videos && Array.isArray(value.videos.items)) return value.videos.items;
  if (value && Array.isArray(value.videos)) return value.videos;
  return [];
}

function toCard(row, site, hostBase) {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id != null ? row.id : row.video_id != null ? row.video_id : '');
  const title = text(row.title, 240);
  if (!/^[1-9]\d{0,18}$/.test(id) || !title) return null;
  const count = Number(row.episode_count != null ? row.episode_count : row.total_episodes) || 0;
  const out = {
    vod_id: '/video/' + id + '/',
    vod_name: title,
    vod_pic: coverUrl(row.cover, site, hostBase),
  };
  if (count > 0) out.vod_remarks = (row.is_finished ? '全' : '更新至') + count + '集';
  return out;
}

function mapVideoPage(value, page, site, hostBase, size) {
  const limit = size || 30;
  const rows = videoRows(value);
  const seen = new Set();
  const list = [];
  for (const row of rows) {
    const item = toCard(row, site, hostBase);
    if (!item) continue;
    if (seen.has(item.vod_id)) continue;
    seen.add(item.vod_id);
    list.push(item);
  }
  let pagecount = page;
  let total;
  const pag = value && typeof value === 'object' ? value.pagination : null;
  if (pag && typeof pag === 'object') {
    const pages = Number(pag.pages != null ? pag.pages : pag.total_pages);
    if (Number.isFinite(pages) && pages > 0) pagecount = pages;
    else if (Number(pag.total) > 0) pagecount = Math.max(1, Math.ceil(Number(pag.total) / limit));
    if (Number.isFinite(Number(pag.total))) total = Number(pag.total);
  } else if (rows.length >= limit) {
    pagecount = page + 1;
  }
  const out = { page, pagecount: Math.max(page, pagecount), limit, list };
  if (total !== undefined) out.total = total;
  return out;
}

function collectCategories(data) {
  const items = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
  const out = [];
  for (const row of items) {
    const route = String((row && row.route) || '').replace(/^\/+|\/+$/g, '');
    const name = text(row && row.name, 80);
    if (!name || !/^[A-Za-z0-9_-]{1,64}$/.test(route)) continue;
    if (DEAD_ROUTES.has(route)) continue;
    const typeId = ROUTE_ALIASES[route] || 'category:' + route;
    if (out.some((x) => x.type_id === typeId)) continue;
    out.push({ type_id: typeId, type_name: name });
  }
  if (!out.length) {
    out.push({ type_id: 'drama', type_name: '短剧' }, { type_id: 'comic', type_name: '漫剧' });
  }
  return out;
}

function collectTopicOptions(data) {
  const rows = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
  const out = [];
  for (const row of rows) {
    const value = String((row && (row.slug || row.route)) || '');
    const label = text(row && (row.title || row.name), 80);
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(value) || !label) continue;
    if (out.some((x) => x.v === value)) continue;
    out.push({ n: label, v: value });
    if (out.length >= 500) break;
  }
  return out;
}

function collectTagOptions(data) {
  const cats = data && Array.isArray(data.categories) ? data.categories : [];
  const out = [];
  for (const c of cats) {
    if (!String((c && c.name) || '').includes('题材')) continue;
    for (const t of Array.isArray(c && c.tags) ? c.tags : []) {
      const name = String((t && t.name) || '');
      if (!name || /[\u0000-\u001f\u007f]/.test(name)) continue;
      if (out.some((x) => x.v === name)) continue;
      out.push({ n: text(name, 80), v: name });
      if (out.length >= 499) break;
    }
  }
  return out;
}

function extractInitialData(html) {
  const m = /<script\b[^>]*\bid\s*=\s*["']?videoInitialData["']?[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(m[1].trim());
  } catch (_) {
    return null;
  }
}

function extractEpisodes(html, vid, site) {
  const episodes = new Map();
  const re = /<a\b[^>]*\bdata-ep-id\s*=\s*["']?(\d+)["']?[^>]*\bhref\s*=\s*["']([^"']+)["']|<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\bdata-ep-id\s*=\s*["']?(\d+)["']?/gi;
  let m;
  while ((m = re.exec(html))) {
    const ep = Number(m[1] || m[4]);
    const href = decodeHtml(m[2] || m[3] || '');
    if (!Number.isInteger(ep) || ep < 1 || ep > 10000) continue;
    const parsed = episodePath(href, site);
    if (parsed && parsed.video === vid && parsed.ep === ep) {
      episodes.set(ep, { id: parsed.path, name: '第' + ep + '集' });
    }
  }
  return episodes;
}

/* ------------------------------------------------------------------ */
/* 猫源插件（spider）                                                  */
/* ------------------------------------------------------------------ */

function readSpiderConfig(config) {
  const c = (config && (config[HG_KEY] || config.huangguoai)) || {};
  const raw = String(c.url || '').trim();
  let site = DEFAULT_SITE;
  let custom = false;
  if (raw) {
    try {
      const u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        site = u.origin;
        custom = true;
      }
    } catch (_) {}
  }
  const timeout = Math.max(5, Math.min(30, Number(c.timeout) || 15));
  return {
    site,
    custom,
    cookie: String(c.cookie || '').replace(/[\r\n]/g, '').trim(),
    timeoutMs: timeout * 1000,
  };
}

function createSpider(env) {
  const e = env || {};
  const cfg = readSpiderConfig(e.config);
  const state = { site: cfg.site, cookie: cfg.cookie };
  const client = new HgClient(Object.assign({}, cfg, { onOrigin: (s) => { state.site = s; } }));

  function siteOf() {
    return state.site;
  }

  async function fetchDetail(vid, hostBase) {
    const res = await client.request('GET', '/video/' + vid + '/');
    client.ensureOk(res);
    const html = res.text();
    const data = extractInitialData(html);
    if (!data || String(data.id) !== vid) throw new Error('影片详情结构已变化，未找到对应影片信息');

    let episodes = extractEpisodes(html, vid, siteOf());
    if (!episodes.size) {
      const tracking = data.trackingEpisodes && typeof data.trackingEpisodes === 'object' ? data.trackingEpisodes : {};
      for (const key of Object.keys(tracking)) {
        const n = Number(key);
        if (Number.isInteger(n) && n > 0 && n <= 10000) episodes.set(n, { id: episodeUrl(vid, n), name: '第' + n + '集' });
      }
    }
    if (!episodes.size) {
      const n = Number(data.ep) || 1;
      episodes.set(n, { id: episodeUrl(vid, n), name: '正片' });
    }

    const sorted = Array.from(episodes.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([n, v]) => ({ ep: n, name: v.name || '第' + n + '集' }));

    const playUrls = (stream) => sorted.map((it) => it.name + '$' + vid + '|' + it.ep + '|' + stream).join('#');
    const title =
      text(data.title, 240) ||
      (function () {
        const m = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
        return m ? text(decodeHtml(m[1].replace(/<[^>]+>/g, '')), 240) : '';
      })() ||
      '黄果短剧 ' + vid;

    const vod = {
      vod_id: '/video/' + vid + '/',
      vod_name: title,
      vod_pic: coverUrl(data.posterSrc || data.coverSrc, siteOf(), hostBase),
      vod_remarks: sorted.length ? '全' + sorted.length + '集' : '',
      vod_content: text(data.description, 65536),
      vod_play_from: '默认线路$$$HEVC线路',
      vod_play_url: playUrls('main') + '$$$' + playUrls('hevc'),
    };
    return vod;
  }

  const spider = {
    meta: { key: HG_KEY, name: HG_NAME, type: HG_TYPE },
    client,

    async init() {
      return { siteUrl: siteOf() };
    },

    async home(ctx) {
      const hostBase = baseUrlOf(ctx);
      const [catsData, topicsData, tagsData] = await Promise.all([
        client.publicGet('/api/site/categories/video').catch(() => null),
        client.publicGet('/api/topics').catch(() => null),
        client.publicGet('/api/tags').catch(() => null),
      ]);

      const classes = [
        { type_id: '/', type_name: '首页推荐' },
        { type_id: 'latest', type_name: '最近上新' },
        { type_id: 'rank', type_name: '排行榜' },
      ];

      const topicOptions = collectTopicOptions(topicsData);
      if (topicOptions.length) classes.push({ type_id: 'topic', type_name: '精选专题' });

      for (const c of collectCategories(catsData)) classes.push(c);

      const tagOptions = collectTagOptions(tagsData);
      if (tagOptions.length) classes.push({ type_id: 'tags', type_name: '题材筛选' });
      classes.push({ type_id: 'diag', type_name: '线路诊断' });

      const filters = {};
      if (topicOptions.length) filters.topic = [{ name: '专题', key: 'topic', value: topicOptions }];
      if (tagOptions.length) filters.tags = [{ name: '题材', key: 'tag', value: [{ n: '全部', v: '' }].concat(tagOptions) }];

      let list = [];
      let listErr = '';
      try {
        const value = await client.publicGet('/api/videos?page=1&size=30');
        list = mapVideoPage(value, 1, siteOf(), hostBase, 30).list;
      } catch (err) {
        listErr = errText(err);
      }

      const out = { class: classes, filters, list };
      if (listErr) out.msg = listErr;
      return out;
    },

    async homeVod(ctx) {
      const hostBase = baseUrlOf(ctx);
      const out = await client.publicGet('/api/videos?page=1&size=30');
      return { list: mapVideoPage(out, 1, siteOf(), hostBase, 30).list };
    },

    async category(ctx) {
      const hostBase = baseUrlOf(ctx);
      const body = (ctx && ctx.body) || {};
      const id = String(body.id != null ? body.id : body.tid != null ? body.tid : '/');
      const page = toPage(body.page != null ? body.page : body.pg != null ? body.pg : 1);
      const filters = body.filters || body.extend || {};
      const size = 30;
      try {
        let value;
        if (id === 'diag') {
          const status = await client.originWorks(siteOf()).catch(() => false);
          const detail = client.lastError || (status ? '线路正常，接口返回数据' : '线路无法访问，请检查手机网络或切换网络');
          return {
            page,
            pagecount: page,
            list: [{
              vod_id: '/video/diag/',
              vod_name: '线路 ' + siteOf() + ' · ' + (status ? '正常' : '不通') + ' · ' + detail,
              vod_pic: '',
              vod_remarks: '诊断',
              vod_content: detail,
              vod_play_from: '诊断',
              vod_play_url: '状态#' + siteOf(),
            }],
          };
        } else if (id === 'topic') {
          const topic = String(filters.topic || '');
          if (!/^[A-Za-z0-9_-]{1,200}$/.test(topic)) return emptyPage(page, '请选择一个专题');
          const data = await client.publicGet('/api/topics/' + encodeURIComponent(topic) + '?page=' + page + '&size=' + size);
          value = data && data.videos ? data.videos : data;
        } else if (id === 'tags') {
          const tag = String(filters.tag || '');
          if (tag && /[\u0000-\u001f\u007f]/.test(tag)) return emptyPage(page, '请选择有效题材');
          value = tag
            ? await client.publicGet('/api/videos/tag/' + encodeURIComponent(tag) + '?page=' + page + '&size=' + size)
            : await client.publicGet('/api/videos?page=' + page + '&size=' + size);
        } else if (id === 'rank') {
          value = await client.publicGet('/api/ranks/hot?page=' + page + '&size=' + size);
        } else if (id === 'latest') {
          value = await client.publicGet('/api/videos?page=' + page + '&size=' + size + '&sort=new');
        } else if (id === 'drama') {
          value = await client.publicGet('/api/videos/category/ai-duanju?page=' + page + '&size=' + size);
        } else if (id === 'comic') {
          value = await client.publicGet('/api/videos/category/ai-manju?page=' + page + '&size=' + size);
        } else if (id.indexOf('category:') === 0) {
          const route = id.slice(9);
          if (!/^[A-Za-z0-9_-]+$/.test(route)) return emptyPage(page, '栏目无效，请刷新分类');
          value = await client.publicGet('/api/videos/category/' + route + '?page=' + page + '&size=' + size);
        } else if (id === '/' || id === 'home') {
          value = await client.publicGet('/api/videos?page=' + page + '&size=' + size);
        } else {
          return emptyPage(page, '栏目已变化，请刷新分类后重新选择');
        }
        return mapVideoPage(value, page, siteOf(), hostBase, size);
      } catch (err) {
        return emptyPage(page, errText(err));
      }
    },

    async detail(ctx) {
      const hostBase = baseUrlOf(ctx);
      const body = (ctx && ctx.body) || {};
      const rawIds = Array.isArray(body.id) ? body.id : [body.id];
      const list = [];
      for (const raw of rawIds.filter(Boolean)) {
        try {
          const parsed = episodePath(String(raw), siteOf());
          const vid = parsed ? parsed.video : null;
          if (!vid) continue;
          const vod = await fetchDetail(vid, hostBase);
          if (vod) list.push(vod);
        } catch (_) {}
      }
      if (!list.length) return { list: [], msg: '影片详情获取失败' };
      return { list };
    },

    async play(ctx) {
      const body = (ctx && ctx.body) || {};
      const rawId = String(body.id != null ? body.id : '');
      const flag = String(body.flag || body.from || '');
      let vid = '';
      let ep = 1;
      let streamKey = 'main';

      const packed = /^(\d+)\|(\d+)\|(main|hevc)$/.exec(rawId);
      if (packed) {
        vid = packed[1];
        ep = Number(packed[2]);
        streamKey = packed[3];
      } else {
        const parsed = episodePath(rawId, siteOf());
        if (parsed) {
          vid = parsed.video;
          ep = parsed.ep;
        }
      }
      if (!vid) return { parse: 0, url: '', msg: '播放参数无效，请重新打开详情' };
      if (/hevc/i.test(flag)) streamKey = 'hevc';

      try {
        const value = await client.encryptedCall('playback', {
          method: 'POST',
          path: '/api/videos/' + vid + '/episodes/' + ep + '/playback',
          body: Buffer.from('{}').toString('base64'),
          content_type: 'application/json',
        });
        if (
          String(value.id) !== String(vid) ||
          Number(value.ep) !== ep ||
          value.manifest_method !== 'GET' ||
          !value.streams ||
          !value.streams.main
        ) {
          return { parse: 0, url: '', msg: '播放接口返回的影片或选集身份不匹配' };
        }
        const referer = siteOf() + episodeUrl(vid, ep);
        const cdn = value.cdn || {};
        const raw = value.streams[streamKey] || value.streams.main;
        const url = resolveUrl(raw, referer);
        if (!url) return { parse: 0, url: '', msg: '播放接口没有返回有效的 HTTP 媒体地址' };

        const header = { 'User-Agent': HG_UA, Referer: referer, Origin: siteOf() };
        const playlist = /\.m3u8(?:[?#]|$)/i.test(url);
        const segment = /\.(?:ts|m4s|key)(?:[?#]|$)/i.test(url);
        const authOk = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(String(cdn.authKey || '')) && cdn.authValue;
        if (authOk && ((playlist && cdn.m3u8Enabled) || (segment && cdn.otherEnabled))) {
          header[String(cdn.authKey)] = String(cdn.authValue);
          header['x-cdn-app'] = String(cdn.app || '');
        }

        const out = { parse: 0, url, header };
        const fmt = playlist ? 'application/vnd.apple.mpegurl' : mimeOf(url);
        if (fmt) out.format = fmt;
        return out;
      } catch (err) {
        return { parse: 0, url: '', msg: errText(err) };
      }
    },

    async search(ctx) {
      const hostBase = baseUrlOf(ctx);
      const body = (ctx && ctx.body) || {};
      const keyword = String(body.wd || body.key || body.keyword || '').trim();
      const page = toPage(body.page != null ? body.page : body.pg != null ? body.pg : 1);
      if (!keyword || keyword.length > 200) return emptyPage(page, '请输入 1–200 个字符的搜索词');
      try {
        const value = await client.encryptedCall('dynamic', {
          method: 'GET',
          path: '/api/search?q=' + encodeURIComponent(keyword) + '&type=video&page=' + page + '&size=30',
          body: '',
          content_type: '',
        });
        return mapVideoPage(value, page, siteOf(), hostBase, 30);
      } catch (err) {
        return emptyPage(page, errText(err));
      }
    },

    async test(ctx) {
      const out = { siteUrl: siteOf() };
      try {
        const home = await spider.home(ctx);
        out.home = { class: home.class ? home.class.length : 0, list: home.list ? home.list.length : 0, filters: Object.keys(home.filters || {}) };
        const firstId = home.class && home.class[0] ? home.class[0].type_id : '/';
        const cat = await spider.category(Object.assign({}, ctx, { body: { id: firstId, page: 1, filters: {} } }));
        out.category = { page: cat.page, pagecount: cat.pagecount, list: cat.list ? cat.list.length : 0 };
        if (cat.list && cat.list[0]) {
          const d = await spider.detail(Object.assign({}, ctx, { body: { id: cat.list[0].vod_id } }));
          const vod = d.list && d.list[0];
          const groups = vod ? String(vod.vod_play_url || '').split('$$$') : [];
          out.detail = vod
            ? { name: vod.vod_name, from: vod.vod_play_from, episodes: groups.map((g) => g.split('#').filter(Boolean).length) }
            : null;
          if (vod) {
            const firstEntry = groups[0].split('#')[0];
            const firstUrl = firstEntry.indexOf('$') >= 0 ? firstEntry.slice(firstEntry.indexOf('$') + 1) : firstEntry;
            const p = await spider.play(Object.assign({}, ctx, { body: { id: firstUrl, flag: '默认线路' } }));
            out.play = { parse: p.parse, ok: !!p.url, url: p.url ? p.url.slice(0, 120) : '', msg: p.msg || '' };
          }
        }
        const s = await spider.search(Object.assign({}, ctx, { body: { wd: '神瞳', page: 1 } }));
        out.search = { page: s.page, pagecount: s.pagecount, list: s.list ? s.list.length : 0, msg: s.msg || '' };
      } catch (err) {
        out.error = errText(err);
      }
      return out;
    },
  };

  return spider;
}

/* ------------------------------------------------------------------ */
/* 本地 HTTP 服务（猫爪 spider 协议）                                  */
/* ------------------------------------------------------------------ */

const ACTION_BY_PATH = new Set(['init', 'home', 'homeVod', 'category', 'detail', 'play', 'search']);

function readBody(req, limit) {
  const max = limit || 2 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new Error('请求体过大'));
        try {
          req.destroy();
        } catch (_) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj == null ? null : obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendBuffer(res, code, buf, mime) {
  res.writeHead(code, {
    'Content-Type': mime || 'application/octet-stream',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(buf);
}

class HgCatServer {
  constructor(clientConfig) {
    this.config = clientConfig || {};
    this.spider = createSpider({ config: this.config });
    this.prefix = '/spider/' + HG_SITE_KEY;
    this.typePrefix = this.prefix + '/' + HG_TYPE;
    this.server = null;
    this.stop = false;
    this.imageCache = new Map();
  }

  address() {
    const a = this.server && this.server.address();
    if (!a || typeof a === 'string') return a || null;
    return Object.assign({}, a, { url: 'http://127.0.0.1:' + a.port, dynamic: 'js2p://_WEB_' });
  }

  listen(port) {
    const self = this;
    const handler = (req, res) => {
      self.handle(req, res).catch((err) => {
        try {
          sendJson(res, 500, { error: errText(err) });
        } catch (_) {}
      });
    };
    // CatPawOpen / 猫爪宿主提供 server 工厂并接管监听（127.0.0.1 随机端口）。
    const factory = typeof globalThis.catServerFactory === 'function'
      ? globalThis.catServerFactory
      : null;
    if (factory) {
      this.server = factory(handler);
      return new Promise((resolve, reject) => {
        self.server.once('error', reject);
        self.server.listen(() => {
          self.server.off('error', reject);
          resolve(self);
        });
      });
    }
    const startPort = Number(port) || Number(process.env.DEV_HTTP_PORT || process.env.PORT || 9988);
    const host = process.env.HOST || '0.0.0.0';
    this.server = http.createServer(handler);
    return new Promise((resolve, reject) => {
      let current = startPort;
      const tryListen = () => {
        self.server.once('error', (err) => {
          if (err && err.code === 'EADDRINUSE') {
            current += 1;
            tryListen();
            return;
          }
          reject(err);
        });
        self.server.listen(current, host, () => resolve(self));
      };
      tryListen();
    });
  }

  close() {
    this.stop = true;
    const s = this.server;
    this.server = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        s.close(() => resolve());
        if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      } catch (_) {
        resolve();
      }
    });
  }

  buildConfig(base) {
    // CatPawOpen 宿主要求 /config 的 api 为以 /spider/ 开头的相对路径；
    // 独立运行时仍返回带主机地址的完整 URL。
    const apiBase = typeof globalThis.catServerFactory === 'function' ? '' : (base || '');
    return {
      video: {
        sites: [
          {
            key: HG_SITE_KEY,
            name: HG_NAME,
            type: HG_TYPE,
            api: apiBase + this.typePrefix,
            searchable: 1,
            quickSearch: 1,
            filterable: 1,
          },
        ],
        danmuSearchUrl: apiBase + '/danmusearch',
      },
      read: { sites: [] },
      comic: { sites: [] },
      music: { sites: [] },
      pan: { sites: [] },
      color: [],
    };
  }

  async makeCtx(req, url) {
    let body = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      const buf = await readBody(req);
      if (buf.length) {
        try {
          body = JSON.parse(buf.toString('utf8'));
        } catch (_) {
          body = {};
        }
      }
    }
    const query = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    return {
      body: body && typeof body === 'object' ? body : {},
      query,
      params: {},
      headers: req.headers || {},
      method: req.method,
      url: url.pathname,
      server: this,
      serverPort: this.address() ? this.address().port : undefined,
    };
  }

  async handleImageProxy(req, res, url) {
    const target = resolveUrl(url.searchParams.get('url') || '', '');
    if (!target) return sendJson(res, 400, { error: 'missing url' });
    let custom = {};
    try {
      custom = JSON.parse(url.searchParams.get('customHeaders') || '{}') || {};
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid customHeaders' });
    }
    try {
      const r = await httpFetch('GET', target, {
        headers: Object.assign({ 'User-Agent': HG_UA }, custom),
        timeoutMs: 10000,
      });
      const mime = detectImageMime(r.buffer) || String(r.headers['content-type'] || '');
      if (r.status !== 200 || !/^image\//i.test(mime)) return sendJson(res, 415, { error: 'not image' });
      sendBuffer(res, 200, r.buffer, mime);
    } catch (_) {
      sendJson(res, 502, { error: 'fetch failed' });
    }
  }

  async handleHgImage(req, res, url, ctx) {
    const target = resolveUrl(url.searchParams.get('url') || '', '');
    if (!target) return sendJson(res, 400, { error: 'missing url' });
    const hit = this.imageCache.get(target);
    if (hit && hit.at > Date.now() - 3600 * 1000) return sendBuffer(res, 200, hit.buf, hit.mime);

    const client = this.spider.client;
    try {
      const r = await client.request('GET', target);
      if (r.status !== 200 || !r.buffer.length) return sendJson(res, 502, { error: 'upstream ' + r.status });
      let buf = r.buffer;
      let mime = detectImageMime(buf);
      if (!mime) {
        const proto = await client.imageProtocol().catch(() => null);
        if (proto && buf.length % 16 === 0) {
          try {
            const dec = decryptCover(buf, proto);
            const m = detectImageMime(dec);
            if (m) {
              buf = dec;
              mime = m;
            }
          } catch (_) {}
        }
      }
      if (!mime) mime = String(r.headers['content-type'] || 'image/jpeg');
      if (this.imageCache.size >= 200) this.imageCache.delete(this.imageCache.keys().next().value);
      this.imageCache.set(target, { buf, mime, at: Date.now() });
      sendBuffer(res, 200, buf, mime);
    } catch (_) {
      sendJson(res, 502, { error: 'fetch failed' });
    }
  }

  async handle(req, res) {
    if ((req.method || 'GET').toUpperCase() === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      });
      return res.end();
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const base = baseUrlOf({ headers: req.headers, serverPort: this.address() ? this.address().port : undefined });

    if (method === 'GET' && pathname === '/health') return sendJson(res, 200, { ok: true, name: 'CatVodSpiderios' });
    if (method === 'GET' && pathname === '/check') return sendJson(res, 200, { run: !this.stop });
    if (method === 'GET' && (pathname === '/config' || pathname === '/full-config')) return sendJson(res, 200, this.buildConfig(base));
    if (method === 'GET' && pathname === '/imageProxy') return this.handleImageProxy(req, res, url);

    const ctx = await this.makeCtx(req, url);

    if (method === 'GET' && (pathname === '/hgimg' || pathname === '/image')) {
      return this.handleHgImage(req, res, url, ctx);
    }

    let rest = null;
    if (pathname === this.typePrefix || pathname.startsWith(this.typePrefix + '/')) {
      rest = pathname.slice(this.typePrefix.length);
    } else if (pathname === this.prefix || pathname.startsWith(this.prefix + '/')) {
      rest = pathname.slice(this.prefix.length);
    }

    if (rest !== null) {
      const action = rest.replace(/^\/+/, '').split('/')[0];
      if (method === 'GET' && action === 'test') {
        const out = await this.spider.test(ctx);
        return sendJson(res, 200, out);
      }
      if (method === 'POST' && ACTION_BY_PATH.has(action) && typeof this.spider[action] === 'function') {
        try {
          const out = await this.spider[action](ctx);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 200, { list: [], msg: errText(err), error: errText(err) });
        }
      }
    }

    sendJson(res, 404, { error: 'not found' });
  }
}

/* ------------------------------------------------------------------ */
/* 导出：与参考猫源同款 start(config) / stop()                          */
/* ------------------------------------------------------------------ */

let currentServer = null;

async function start(clientConfig) {
  if (currentServer) await stop();
  const srv = new HgCatServer(clientConfig || {});
  await srv.listen();
  currentServer = srv;
  return srv;
}

async function stop() {
  if (!currentServer) return;
  const srv = currentServer;
  currentServer = null;
  await srv.close();
}

module.exports = { start, stop, createSpider, HgClient };
