import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import https from 'node:https';

const OB_BIN = process.env.OPENBOX_BIN || '/opt/open-box/openwrt/bin/open-box';
const OB_BASE = process.env.OPENBOX_URL || 'http://127.0.0.1:3036';
const OB_META = process.env.OPENBOX_META || '/opt/open-box/meta.json';
const OB_DB = process.env.OPENBOX_DB || '/opt/open-box/data/openbox.sqlite';

function runOb(args) {
  return execFileSync(OB_BIN, args, { encoding: 'utf8', timeout: 15000 }).trim();
}

// Node's built-in fetch (undici) needs WebAssembly, which is unavailable under
// --jitless on this kernel.  The panel API is plain local HTTP, so use the
// native http client instead.
function httpRequest(base, method, path, body = undefined, headers = {}, timeout = 45000) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(path, base); } catch (e) { reject(e); return; }
    const lib = url.protocol === 'https:' ? https : http;
    const data = body === undefined ? null : JSON.stringify(body);
    const h = { Accept: 'application/json', ...headers };
    if (data !== null) {
      h['Content-Type'] = h['Content-Type'] || 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: h,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('request timeout')));
    req.on('error', (e) => reject(e));
    if (data !== null) req.write(data);
    req.end();
  });
}

export function openboxPassword() {
  // The panel stores its access password in app_storage; reading the DB is
  // much faster and more reliable under load than spawning the CLI.
  try {
    const db = new DatabaseSync(OB_DB, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM app_storage WHERE key=?').get('config/access-password');
      if (row && row.value) return String(row.value);
    } finally {
      try { db.close(); } catch {}
    }
  } catch {}
  try {
    return runOb(['password']);
  } catch (e) {
    throw new Error('无法读取 Open-Box 面板密码: ' + e.message);
  }
}

export function openboxMeta() {
  try {
    return JSON.parse(fs.readFileSync(OB_META, 'utf8'));
  } catch {
    return {};
  }
}

export function openboxKernelInfo() {
  // Reading two large Go binaries just to print their versions is expensive on
  // this router.  The selected kernel lives in etc/router-kernel and the
  // installed versions are recorded in meta.json after install/upgrade.
  let kernel = 'sing-box';
  try {
    const v = fs.readFileSync('/opt/open-box/etc/router-kernel', 'utf8').trim();
    if (v === 'sing-box' || v === 'mihomo') kernel = v;
  } catch {}
  const meta = openboxMeta();
  const out = {
    kernel,
    singbox: meta.singboxVersion || '',
    mihomo: meta.mihomoVersion || '',
    raw: '',
  };
  try {
    if (!kernel) throw new Error('无法读取内核选择');
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

export class OpenBoxError extends Error {
  constructor(message, status = 0, body = '') {
    super(message);
    this.name = 'OpenBoxError';
    this.status = status;
    this.body = body;
  }
}

export class OpenBoxClient {
  constructor(base = OB_BASE) {
    this.base = base;
    this.cookie = '';
    this.passwordCache = '';
    this.passwordAt = 0;
    this.loginAt = 0;
  }

  password(force = false) {
    const now = Date.now();
    if (!force && this.passwordCache && now - this.passwordAt < 60000) return this.passwordCache;
    this.passwordCache = openboxPassword();
    this.passwordAt = now;
    return this.passwordCache;
  }

  async login(force = false) {
    if (!force && this.cookie && Date.now() - this.loginAt < 30 * 60 * 1000) return;
    const password = this.password(true);
    let res;
    try {
      res = await httpRequest(this.base, 'POST', '/api/auth/login', { password }, {}, 10000);
    } catch (e) {
      throw new OpenBoxError(`Open-Box 登录失败: ${e.message}`);
    }
    const text = res.text;
    if (res.status < 200 || res.status >= 300) throw new OpenBoxError(`Open-Box 登录失败 (HTTP ${res.status})`, res.status, text);
    const cookies = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie']
      : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
    const raw = cookies[0] || '';
    const pair = raw.split(';')[0];
    if (!pair) {
      // Some versions return a token body instead of a cookie.
      let token = '';
      try { token = JSON.parse(text).token || ''; } catch {}
      if (!token) throw new OpenBoxError('Open-Box 登录响应没有会话 Cookie');
      this.cookie = 'openbox_token=' + token;
    } else {
      this.cookie = pair;
    }
    this.loginAt = Date.now();
  }

  async request(method, path, body, { timeout = 45000, raw = false, retry = true, attempts } = {}) {
    // GET 是幂等的：OpenBox 面板重启/忙时可能出现 request timeout 或连接
    // 重置（例如 discovery 索引构建刚好碰上面板重启）。重试几次即可恢复，
    // 避免把一次瞬时失败永久写进规则集索引缓存。写操作不重试。
    const maxAttempts = Math.max(1, Number(attempts) || (method === 'GET' ? 3 : 1));
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.login();
        const headers = { Accept: 'application/json' };
        if (this.cookie) headers.Cookie = this.cookie;
        let res;
        try {
          res = await httpRequest(this.base, method, path, body, headers, timeout);
        } catch (e) {
          throw new OpenBoxError(`请求 Open-Box 失败: ${e.message}`);
        }
        const text = res.text;
        if (res.status === 401 && retry) {
          this.cookie = '';
          await this.login(true);
          return this.request(method, path, body, { timeout, raw, retry: false, attempts: 1 });
        }
        if (res.status < 200 || res.status >= 300) {
          let msg = '';
          try {
            const j = JSON.parse(text);
            msg = j.message || j.error || text;
          } catch {
            msg = text;
          }
          throw new OpenBoxError(`Open-Box API ${method} ${path} -> HTTP ${res.status}: ${String(msg).slice(0, 500)}`, res.status, text);
        }
        if (raw) return text;
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      } catch (e) {
        lastError = e;
        const transient = e instanceof OpenBoxError && (e.status === 0 || e.status >= 500);
        if (!transient || attempt >= maxAttempts) throw e;
        await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
      }
    }
    throw lastError;
  }

  async getProfile() {
    const r = await this.request('GET', '/api/openbox/profile');
    return r.profile;
  }

  async putProfile(patch) {
    const r = await this.request('PUT', '/api/openbox/profile', patch);
    return { profile: r.profile, applied: r.applied, raw: r };
  }

  async getGroups() {
    return this.request('GET', '/api/openbox/groups');
  }

  async putGroups(groups) {
    return this.request('PUT', '/api/openbox/groups', { groups });
  }

  async getSubscriptions() {
    const r = await this.request('GET', '/api/openbox/subscriptions');
    return Array.isArray(r) ? r : (r.subscriptions || []);
  }

  async getClients() {
    const r = await this.request('GET', '/api/openbox/clients', undefined, { timeout: 10000 });
    return r.clients || [];
  }

  async getDeployState() {
    const r = await this.request('GET', '/api/openbox/deploy/state', undefined, { timeout: 10000 });
    return r.state || r;
  }

  async getControllerProxies() {
    const r = await this.request('GET', '/api/controller/proxies', undefined, { timeout: 10000 });
    return r.proxies || {};
  }

  async getControllerConnections() {
    const r = await this.request('GET', '/api/controller/connections', undefined, { timeout: 8000, attempts: 1 });
    return {
      connections: Array.isArray(r.connections) ? r.connections : [],
      downloadTotal: Number(r.downloadTotal) || 0,
      uploadTotal: Number(r.uploadTotal) || 0,
      memory: Number(r.memory) || 0,
    };
  }

  async getNodeScores() {
    return this.request('GET', '/api/openbox/node-quality/scores', undefined, { timeout: 15000 });
  }

  async getNodeQualitySummary() {
    return this.request('GET', '/api/openbox/node-quality?summaryOnly=1', undefined, { timeout: 15000 });
  }

  async getServiceStatus() {
    try {
      return await this.request('GET', '/api/openbox/service/status', undefined, { timeout: 8000, attempts: 1 });
    } catch {
      return null;
    }
  }

  async getPolicyEntries(name, { limit = 5000 } = {}) {
    const q = new URLSearchParams({ name, offset: '0', limit: String(limit) });
    return this.request('GET', '/api/openbox/policies/entries?' + q, undefined, { timeout: 20000 });
  }

  async getRuleSetEntries(tag, { limit = 5000, offset = 0, q = '' } = {}) {
    const params = new URLSearchParams({ tag, offset: String(offset), limit: String(limit) });
    if (q) params.set('q', q);
    // 大型 geosite 规则集在低内存/高负载时单次响应可能超过 20 秒；
    // 配合 request() 的 GET 重试，避免 discovery 把瞬时超时记成永久警告。
    return this.request('GET', '/api/openbox/rulesets/entries?' + params, undefined, { timeout: 30000, attempts: 3 });
  }

  async nodesLatency(tags, { url = '', timeoutMs = 5000 } = {}) {
    return this.request('POST', '/api/openbox/nodes/latency', { tags, url, timeout: timeoutMs }, { timeout: 45000 });
  }

  async switchKernel(kernel) {
    if (!['sing-box', 'mihomo'].includes(kernel)) throw new Error('只支持 sing-box / mihomo 内核');
    return this.request('POST', '/api/openbox/kernel/switch', { kernel }, { timeout: 240000 });
  }
}

export const openbox = new OpenBoxClient();
