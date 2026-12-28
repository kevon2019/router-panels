import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import { Resolver } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getSetting, setSetting, audit } from './db.mjs';

const execFileAsync = promisify(execFile);
const PROXY_URL = process.env.SPLM_GITHUB_PROXY || process.env.SPLM_LOCAL_PROXY || 'http://127.0.0.1:7891';
const REFRESH_MS = 6 * 3600 * 1000;

export const GITHUB_HOSTS_SERVER_TAG = 'ob-gh-accel';
export const GITHUB_DNS_SUFFIXES = [
  'github.com', 'githubusercontent.com', 'githubassets.com', 'github.io',
  'github.blog', 'github.community', 'githubstatus.com', 'github.dev',
  'githubapp.com', 'githubcopilot.com', 'ghcr.io',
];
export const GITHUB_KEY_DOMAINS = [
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'github-production-release-asset-2e65be.s3.amazonaws.com',
];

const SOURCE_DEFS = [
  {
    id: 'github520',
    name: 'GitHub520（HelloGitHub）',
    note: 'GitHub520 官方 hosts；国内可直连获取，更新频繁',
    fetch: [{ url: 'https://raw.hellogithub.com/hosts', proxy: false }],
  },
  {
    id: 'ittuann',
    name: 'GitHub-IP-hosts（ittuann）',
    note: 'GitHub Actions 每周自动维护；经本机 OpenBox 代理获取',
    fetch: [{ url: 'https://raw.githubusercontent.com/ittuann/GitHub-IP-hosts/main/hosts', proxy: true }],
  },
  {
    id: 'adoyle',
    name: 'GitHub-IP-hosts（adoyle-h）',
    note: '更新较新的 GitHub IP hosts 镜像；经本机 OpenBox 代理获取',
    fetch: [{ url: 'https://raw.githubusercontent.com/adoyle-h/GitHub-IP-hosts/master/hosts', proxy: true }],
  },
];

const MIRROR_DEFS = [
  { id: 'gh-proxy.com', name: 'gh-proxy.com' },
  { id: 'gh-proxy.org', name: 'gh-proxy.org' },
  { id: 'edgeone.gh-proxy.org', name: 'edgeone.gh-proxy.org' },
  { id: 'wget.la', name: 'wget.la' },
];

let _refreshing = false;
let _lastError = '';
let _timer = null;

function parseJson(value, fallback = null) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function isGithubDomain(domain) {
  const d = String(domain || '').toLowerCase();
  if (!d) return false;
  if (GITHUB_DNS_SUFFIXES.some((s) => d === s || d.endsWith('.' + s))) return true;
  if (/^github-[a-z0-9-]+\.s3\.amazonaws\.com$/.test(d)) return true;
  if (d === 'github.map.fastly.net' || d === 'github.global.ssl.fastly.net') return true;
  return false;
}

function parseHosts(text) {
  const map = new Map();
  let updatedAt = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const tm = /^#?\s*Auto update time:\s*(.+)$/i.exec(t);
    if (tm) { updatedAt = tm[1].trim(); continue; }
    if (t.startsWith('#')) continue;
    const m = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+(\S+)/.exec(t);
    if (!m) continue;
    const domain = m[2].toLowerCase().replace(/\.$/, '');
    if (!isGithubDomain(domain)) continue;
    let ips = map.get(domain);
    if (!ips) { ips = []; map.set(domain, ips); }
    if (!ips.includes(m[1])) ips.push(m[1]);
  }
  return { map, updatedAt };
}

function redirectOnce(url, status, headers) {
  if (![301, 302, 303, 307, 308].includes(status)) return null;
  const location = headers?.location;
  try { return new URL(location, url).toString(); } catch { return null; }
}

function directGet(url, timeout = 12000, depth = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { reject(e); return; }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'GET',
      headers: { Host: target.host, 'User-Agent': 'smart-proxy-github-accel/1.0', Accept: '*/*' },
      rejectUnauthorized: false,
    }, (res) => {
      if (depth < 4) {
        const next = redirectOnce(url, res.statusCode, res.headers);
        if (next) { res.resume(); resolve(directGet(next, timeout, depth + 1)); return; }
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

function proxyGet(url, timeout = 15000, depth = 0) {
  return new Promise((resolve, reject) => {
    let target, proxy;
    try { target = new URL(url); proxy = new URL(PROXY_URL); } catch (e) { reject(e); return; }
    const port = target.port || (target.protocol === 'https:' ? 443 : 80);
    const req = http.request({
      hostname: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers: { Host: `${target.hostname}:${port}` },
    });
    req.setTimeout(timeout, () => req.destroy(new Error('proxy timeout')));
    req.on('error', reject);
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error('proxy CONNECT ' + res.statusCode));
        return;
      }
      const tlsSocket = target.protocol === 'https:'
        ? tls.connect({ socket, servername: target.hostname, rejectUnauthorized: false })
        : socket;
      tlsSocket.setTimeout(timeout, () => tlsSocket.destroy(new Error('tls timeout')));
      tlsSocket.on('error', reject);
      const inner = http.request({
        host: target.hostname,
        port,
        path: target.pathname + target.search,
        method: 'GET',
        headers: { Host: target.host, 'User-Agent': 'smart-proxy-github-accel/1.0', Accept: '*/*' },
        createConnection: () => tlsSocket,
        agent: false,
      }, (r) => {
        if (depth < 4) {
          const next = redirectOnce(url, r.statusCode, r.headers);
          if (next) { r.resume(); try { tlsSocket.destroy(); } catch {} resolve(proxyGet(next, timeout, depth + 1)); return; }
        }
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: r.headers }));
      });
      inner.setTimeout(timeout, () => inner.destroy(new Error('inner timeout')));
      inner.on('error', reject);
      inner.end();
    });
    req.end();
  });
}

async function fetchText(urls) {
  let lastErr = null;
  for (const item of urls) {
    try {
      const args = ['-sS', '-L', '-k', '--max-time', '20', '-A', 'smart-proxy-github-accel/1.0'];
      if (item.proxy) args.push('-x', PROXY_URL);
      args.push(item.url);
      const { stdout } = await execFileAsync('curl', args, { timeout: 23000, maxBuffer: 8 * 1024 * 1024 });
      if (stdout && stdout.trim()) return stdout;
      lastErr = new Error('empty response');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('fetch failed');
}

function testTcp(ip, port = 443, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host: ip, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(ok ? Date.now() - started : null);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

async function testDomainIps(ips) {
  const list = [...new Set(ips || [])].slice(0, 6);
  if (!list.length) return null;
  const results = await Promise.all(list.map((ip) => testTcp(ip)));
  const ok = results.filter((x) => Number.isFinite(x));
  return ok.length ? Math.min(...ok) : null;
}

async function resolveVia(domain, servers = ['223.5.5.5']) {
  try {
    const resolver = new Resolver();
    resolver.setServers(servers);
    const result = await Promise.race([
      resolver.resolve4(domain),
      new Promise((_, reject) => setTimeout(() => reject(new Error('dns timeout')), 2500)),
    ]);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

function bestMapFor(sourceMap, keyIps) {
  const best = {};
  for (const [domain, ips] of sourceMap) {
    let chosen = ips[0];
    const candidates = keyIps?.get(domain);
    if (candidates && candidates.length) chosen = candidates[0].ip;
    if (chosen) best[domain] = chosen;
  }
  return best;
}

async function scoreScheme(id, name, note, kind, best, keyIps, updatedAt, fetchedAt, error) {
  let score = null;
  let coverage = 0;
  const perDomain = {};
  if (!error) {
    const values = [];
    for (const domain of GITHUB_KEY_DOMAINS) {
      const entry = keyIps?.get(domain);
      if (!entry || !entry.length) continue;
      perDomain[domain] = entry[0].ms;
      values.push(entry[0].ms);
    }
    coverage = values.length;
    if (coverage) score = Math.round(values.reduce((a, b) => a + b, 0) / coverage);
  }
  return {
    id, name, note, kind, scoreMs: score, coverage, totalKeyDomains: GITHUB_KEY_DOMAINS.length,
    domainCount: Object.keys(best || {}).length,
    updatedAt: updatedAt || null, fetchedAt: fetchedAt || null, error: error || null,
    valid: Boolean(!error && coverage >= 2 && (perDomain['github.com'] || perDomain['codeload.github.com'])),
    perDomain,
  };
}

async function fetchSource(def) {
  const fetchedAt = new Date().toISOString();
  try {
    const text = await fetchText(def.fetch);
    const parsed = parseHosts(text);
    const keyIps = new Map();
    const pairs = await Promise.all(GITHUB_KEY_DOMAINS
      .filter((d) => (parsed.map.get(d) || []).length)
      .map(async (domain) => {
        const results = await Promise.all((parsed.map.get(domain) || []).slice(0, 6)
          .map(async (ip) => ({ ip, ms: await testTcp(ip) })));
        const evaluated = results.filter((x) => Number.isFinite(x.ms)).sort((a, b) => a.ms - b.ms);
        return [domain, evaluated];
      }));
    for (const [domain, evaluated] of pairs) if (evaluated.length) keyIps.set(domain, evaluated);
    return { def, map: parsed.map, keyIps, updatedAt: parsed.updatedAt, fetchedAt, error: null };
  } catch (e) {
    return { def, map: new Map(), keyIps: new Map(), updatedAt: null, fetchedAt, error: e.message };
  }
}

async function buildOfficial(unionDomains) {
  const map = new Map();
  const pairs = await Promise.all([...unionDomains].map(async (domain) => [domain, await resolveVia(domain)]));
  for (const [domain, ips] of pairs) if (ips.length) map.set(domain, ips);
  return map;
}

async function testMirror(def) {
  const url = `https://${def.id}/https://raw.githubusercontent.com/521xueweihan/GitHub520/master/hosts`;
  const started = Date.now();
  try {
    // 与设备实际路径一致：经本机 OpenBox 混合入口测速，避免路由器本机直连被阻断时
    // 把设备经代理可用的镜像误判为失败。
    const args = ['-sS', '-L', '-k', '--max-time', '8', '-A', 'smart-proxy-github-accel/1.0', '-x', PROXY_URL, url];
    const { stdout } = await execFileAsync('curl', args, { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    if (stdout && stdout.trim()) return { id: def.id, name: def.name, ok: true, ms: Date.now() - started, error: null };
    return { id: def.id, name: def.name, ok: false, ms: Date.now() - started, error: 'empty response' };
  } catch (e) {
    return { id: def.id, name: def.name, ok: false, ms: Date.now() - started, error: e.message };
  }
}

function setHostsForScheme(schemes, id) {
  const scheme = schemes?.[id];
  if (!scheme || !scheme.best || !Object.keys(scheme.best).length) {
    throw new Error('方案没有可用 IP');
  }
  const domains = scheme.best;
  const exact = Object.keys(domains).filter((d) => !GITHUB_DNS_SUFFIXES.some((s) => d === s || d.endsWith('.' + s)));
  const hosts = {
    source: id, name: scheme.name || id, at: new Date().toISOString(),
    domains,
    routeDomains: { suffixes: GITHUB_DNS_SUFFIXES, exact },
  };
  setSetting('github_accel_hosts', JSON.stringify(hosts));
  return hosts;
}

export function getFallbackState() {
  const last = parseJson(getSetting('github_accel_last', 'null'));
  const hosts = parseJson(getSetting('github_accel_hosts', 'null'));
  const mode = getSetting('github_accel_mode', 'auto') || 'auto';
  const selected = getSetting('github_accel_selected', '') || '';
  const enabled = getSetting('github_accel_enabled', '0') === '1';
  return {
    github: {
      enabled,
      mode,
      selected,
      last: last,
      hosts,
      refreshing: _refreshing,
      lastError: _lastError,
      sources: SOURCE_DEFS.map((s) => ({ id: s.id, name: s.name, note: s.note, fetch: s.fetch.map((f) => ({ url: f.url, proxy: f.proxy })) })),
      keyDomains: GITHUB_KEY_DOMAINS,
      dnsSuffixes: GITHUB_DNS_SUFFIXES,
      refreshIntervalMs: REFRESH_MS,
    },
  };
}

export async function refreshGithubAccel({ force = false } = {}) {
  if (_refreshing) return getFallbackState();
  const last = parseJson(getSetting('github_accel_last', 'null'));
  if (!force && last && Date.now() - Date.parse(last.at || 0) < REFRESH_MS && last.results?.length) {
    return getFallbackState();
  }
  _refreshing = true;
  _lastError = '';
  try {
    const fetched = await Promise.all(SOURCE_DEFS.map(fetchSource));
    const union = new Set();
    for (const s of fetched) for (const d of s.map.keys()) union.add(d);
    const officialMap = await buildOfficial(union);
    const schemes = {};
    for (const s of fetched) {
      const best = {};
      const keyIps = new Map();
      for (const [domain, ips] of s.map) {
        const tested = s.keyIps.get(domain);
        if (tested && tested.length) {
          best[domain] = tested[0].ip;
          keyIps.set(domain, tested);
        } else if (ips.length) {
          best[domain] = ips[0];
        }
      }
      schemes[s.def.id] = {
        name: s.def.name, kind: 'source', note: s.def.note, best, keyIps,
        map: s.map, updatedAt: s.updatedAt, fetchedAt: s.fetchedAt, error: s.error,
      };
    }
    // Official DNS scheme
    const officialKeyIps = new Map();
    const officialPairs = await Promise.all(GITHUB_KEY_DOMAINS
      .filter((d) => (officialMap.get(d) || []).length)
      .map(async (domain) => {
        const results = await Promise.all((officialMap.get(domain) || []).slice(0, 6)
          .map(async (ip) => ({ ip, ms: await testTcp(ip) })));
        return [domain, results.filter((x) => Number.isFinite(x.ms)).sort((a, b) => a.ms - b.ms)];
      }));
    for (const [domain, evaluated] of officialPairs) if (evaluated.length) officialKeyIps.set(domain, evaluated);
    const officialBest = {};
    for (const [domain, ips] of officialMap) {
      const tested = officialKeyIps.get(domain);
      officialBest[domain] = tested?.[0]?.ip || ips[0];
    }
    schemes.official = {
      name: '官方 DNS（不使用 hosts 覆盖）', kind: 'official', note: '通过 223.5.5.5 解析 GitHub 官方 IP；当前所有 GitHub 域名走直连，不使用 hosts 覆盖',
      best: officialBest, keyIps: officialKeyIps, map: officialMap, updatedAt: null, fetchedAt: new Date().toISOString(), error: null,
    };
    // Merged scheme: per-domain fastest across all fetched sources + official,
    // falling back to the best-ranked individual scheme for domains that do
    // not have a key-domain probe.
    const provisional = [];
    for (const [id, s] of Object.entries(schemes)) {
      provisional.push(await scoreScheme(id, s.name, s.note, s.kind, s.best, s.keyIps, s.updatedAt, s.fetchedAt, s.error));
    }
    provisional.sort((a, b) => (Number(b.valid) - Number(a.valid)) || ((a.scoreMs ?? 1e9) - (b.scoreMs ?? 1e9)));
    const mergedBest = {};
    const mergedKeyIps = new Map();
    for (const domain of union) {
      const candidates = [];
      for (const s of Object.values(schemes)) {
        const tested = s.keyIps.get(domain);
        if (tested && tested.length) candidates.push(...tested);
        else if (s.best[domain]) candidates.push({ ip: s.best[domain], ms: Number.MAX_SAFE_INTEGER });
      }
      candidates.sort((a, b) => a.ms - b.ms);
      if (candidates.length) {
        mergedBest[domain] = candidates[0].ip;
        if (candidates[0].ms !== Number.MAX_SAFE_INTEGER) mergedKeyIps.set(domain, candidates);
      }
    }
    // For non-key domains, prefer the best individual scheme that has them.
    for (const domain of union) {
      if (mergedBest[domain]) continue;
      const bestSource = provisional.find((r) => schemes[r.id]?.best?.[domain]);
      if (bestSource) mergedBest[domain] = schemes[bestSource.id].best[domain];
    }
    schemes.merged = {
      name: '合并优选（每域名取最快 IP）', kind: 'merged', note: '合并 GitHub520 / ittuann / adoyle-h / 官方 DNS，每个域名至少在多个来源间测速后取最快',
      best: mergedBest, keyIps: mergedKeyIps, map: new Map(Object.entries(mergedBest).map(([d, ip]) => [d, [ip]])),
      updatedAt: null, fetchedAt: new Date().toISOString(), error: null,
    };
    const results = [];
    for (const [id, s] of Object.entries(schemes)) {
      const keyIps = s.keyIps || new Map();
      results.push(await scoreScheme(id, s.name, s.note, s.kind, s.best, keyIps, s.updatedAt, s.fetchedAt, s.error));
    }
    results.sort((a, b) => (Number(b.valid) - Number(a.valid)) || ((a.scoreMs ?? 1e9) - (b.scoreMs ?? 1e9)));
    const mirrors = await Promise.all(MIRROR_DEFS.map(testMirror));
    if (!getSetting('github_accel_mode', '')) setSetting('github_accel_mode', 'auto');
    const mode = getSetting('github_accel_mode', 'auto') || 'auto';
    let selected = getSetting('github_accel_selected', '') || '';
    const selectedResult = results.find((r) => r.id === selected);
    if (mode === 'auto' || !schemes[selected] || !selectedResult?.valid) {
      selected = results.find((r) => r.valid)?.id || results.find((r) => !r.error)?.id || 'official';
      if (mode === 'auto' || !selectedResult?.valid) setSetting('github_accel_selected', selected);
    }
    const publicSchemes = {};
    for (const [id, s] of Object.entries(schemes)) {
      publicSchemes[id] = { best: s.best, name: s.name, kind: s.kind, note: s.note, updatedAt: s.updatedAt, fetchedAt: s.fetchedAt, error: s.error };
    }
    setSetting('github_accel_schemes', JSON.stringify(publicSchemes));
    setSetting('github_accel_last', JSON.stringify({
      at: new Date().toISOString(), results, mirrors,
      keyDomains: GITHUB_KEY_DOMAINS, mode, selected,
    }));
    if (schemes[selected]) setHostsForScheme(publicSchemes, selected);
    audit('github-accel-refresh', `selected=${selected} mode=${mode} result=${results.map((r) => `${r.id}:${r.scoreMs ?? 'x'}ms`).join(',')}`);
    return getFallbackState();
  } catch (e) {
    _lastError = e.message || String(e);
    audit('github-accel-refresh-failed', _lastError);
    throw e;
  } finally {
    _refreshing = false;
  }
}

export function selectGithubAccel({ mode = 'auto', id = '' } = {}) {
  const schemes = parseJson(getSetting('github_accel_schemes', '{}'), {});
  const last = parseJson(getSetting('github_accel_last', 'null'));
  const nextMode = mode === 'manual' ? 'manual' : 'auto';
  let selected = id;
  if (nextMode === 'auto') {
    selected = last?.results?.find((r) => r.valid)?.id || last?.results?.find((r) => !r.error)?.id || '';
  }
  if (!selected || !schemes[selected]) throw new Error('方案不存在，请先刷新测速');
  if (nextMode === 'manual' && !(last?.results || []).some((r) => r.id === selected)) throw new Error('方案不在当前列表');
  setSetting('github_accel_mode', nextMode);
  setSetting('github_accel_selected', selected);
  setHostsForScheme(schemes, selected);
  if (last) {
    last.mode = nextMode;
    last.selected = selected;
    setSetting('github_accel_last', JSON.stringify(last));
  }
  audit('github-accel-select', `mode=${nextMode} selected=${selected}`);
  return getFallbackState();
}

export function setGithubAccelEnabled(enabled) {
  setSetting('github_accel_enabled', enabled ? '1' : '0');
  audit('github-accel-enabled', enabled ? 'on' : 'off');
  return getFallbackState();
}

export async function flushDnsmasqCache() {
  try {
    await execFileAsync('/etc/init.d/dnsmasq', ['reload'], { timeout: 5000 });
  } catch {}
}

export function startGithubAccel() {
  if (_timer) return;
  const run = () => {
    refreshGithubAccel().catch(() => {});
  };
  run();
  _timer = setInterval(run, REFRESH_MS);
  if (_timer.unref) _timer.unref();
}
