'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { X509Certificate } = require('crypto');
const { BASE, run, readText, readJson, writeAtomic, nowLocal } = require('./lib/common');
const { ensureState, loadState, saveState, uniqueId, MAPPING_MODES, WAN_MODES } = require('./lib/state');
const { allApps, normalizeCustomApp, listeningServices } = require('./lib/apps');
const { getWanInfo } = require('./lib/wan');
const { syncMappings, readMappingStatus } = require('./lib/dns');
const { applyMappings, writeDefaultServer, writePanelServer, ensureProxyContainer, nginxTest, containerRunning } = require('./lib/nginx');
const { getFirewallInfo, createRule, deleteRule, toggleRule, ensureCore } = require('./lib/firewall');
const { createBackup, listBackups, restoreBackup, deleteBackup } = require('./lib/backup');
const istore = require('./lib/istore');
const { basicChecks, repair, certInfo } = require('./lib/diag');
const { getCfIngress, syncCfApps } = require('./lib/cf');

const PANEL_DIR = path.join(BASE, 'panel');
const PORT = Number(process.env.V6_PANEL_PORT || 18090);
const PANEL_PUBLIC_PORT = 18444;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8'
};

// The v6 panel is also embedded in LuCI (服务 -> Tailscale 管理面板).
// Allow only the LuCI/console parents; the panel still authenticates every
// request through nginx (Basic Auth or the LuCI sysauth_sso session).
const CSP = "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' http://192.168.1.254:* https://192.168.1.254:* http://luci.example.com:* https://luci.example.com http://istore.example.com:* https://istore.example.com; base-uri 'self'";

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP
  });
  res.end(body);
}

function sendError(res, code, error) {
  return sendJson(res, code, { ok: false, error: error instanceof Error ? error.message : String(error) });
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw new Error('JSON 请求体不合法'); }
}

function csrfOk(req) {
  return req.headers['x-requested-with'] === 'v6-panel';
}

function hasPort(port) {
  const r = run('netstat', ['-lntp'], 5000);
  if (!r.ok) return false;
  return r.out.split('\n').some(line => /\bLISTEN\b/.test(line) && line.includes(`:${port}`));
}

function getCert() {
  try {
    const pem = readText(path.join(BASE, 'certs', 'fullchain.pem')).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    if (!pem) return { error: '未找到证书' };
    const cert = new X509Certificate(pem[0]);
    const validTo = new Date(cert.validTo);
    return {
      subject: cert.subject.replace(/\n/g, ' | '),
      issuer: cert.issuer.replace(/\n/g, ' | '),
      validFrom: cert.validFrom,
      validTo: cert.validTo,
      validToISO: validTo.toISOString(),
      daysLeft: Math.floor((validTo.getTime() - Date.now()) / 86400000)
    };
  } catch (e) {
    return { error: e.message };
  }
}

function getTailscale() {
  const r = run('/usr/sbin/tailscale', ['status', '--json'], 10000);
  if (!r.ok) return { running: false, loggedIn: false, state: 'Unavailable', error: r.err || 'tailscale status failed' };
  let data;
  try { data = JSON.parse(r.out); } catch { return { running: false, loggedIn: false, state: 'InvalidResponse' }; }
  const state = data.BackendState || 'Unknown';
  const self = data.Self || {};
  const peers = Object.values(data.Peer || {});
  const health = Array.isArray(data.Health) ? data.Health : [];
  return {
    running: true,
    loggedIn: state === 'Running',
    state,
    hostname: self.HostName || os.hostname(),
    dnsName: self.DNSName || null,
    ips: Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [],
    peers: peers.length,
    peersOnline: peers.filter(p => p.Online).length,
    health
  };
}

function getStatus() {
  const state = loadState();
  const line = getWanInfo();
  const mappingDns = readMappingStatus();
  const mstatus = mappingDns.mappings || {};
  const mappings = (state.mappings || []).map(m => {
    const d = mstatus[m.id] || null;
    return {
      ...m,
      effectiveMode: d ? d.effectiveMode : (m.wanMode === 'inherit' ? state.globalWanMode : m.wanMode),
      selectedWans: d ? d.selectedWans : [],
      addresses: d ? d.addresses : [],
      state: d ? d.state : (m.enabled ? 'pending' : 'disabled'),
      action: d ? d.action : null,
      error: d ? d.error : null,
      url: `https://${m.host}:18443/`
    };
  });
  const apps = allApps(state);
  // Cloudflare Tunnel entries that point at the panel's own public port are
  // shown together with the IPv6 mappings in the "公网入口" card.
  const cfPublicEntries = apps
    .filter(a => {
      if (a.source !== 'cf-tunnel' || !a.cfHostname || !a.cfService) return false;
      try {
        const u = new URL(a.cfService);
        return Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === PANEL_PUBLIC_PORT;
      } catch {
        return false;
      }
    })
    .map(a => ({
      id: a.id,
      name: a.name,
      host: a.cfHostname,
      url: a.url,
      service: a.cfService,
      source: 'cf-tunnel'
    }));
  const firewall = getFirewallInfo();
  const cert = getCert();
  const tailscale = getTailscale();
  const backups = listBackups();
  const istoreStatus = istore.getIstoreStatus();
  const wildcard = readJson(path.join(BASE, 'ddns-v6.status.json')) || { wans: [] };
  const warnings = [];
  if (firewall.policies.wan.input !== 'REJECT' || firewall.policies.usb5g.input !== 'REJECT') {
    warnings.push('WAN 入站策略尚未全部收口为 REJECT');
  }
  if (!tailscale.loggedIn) warnings.push('Tailscale 尚未登录');
  const w5 = (line.wans || []).find(w => w.name === 'Wan5G');
  if (!w5 || w5.state !== 'ok') warnings.push('Wan5G 暂无公网 IPv6 / AAAA');
  if (cert && typeof cert.daysLeft === 'number' && cert.daysLeft < 20) warnings.push(`证书将在 ${cert.daysLeft} 天内到期`);
  if (mappingDns.error) warnings.push(`映射 AAAA 同步失败：${mappingDns.error}`);
  for (const m of mappings) {
    if (m.enabled && m.state === 'error') warnings.push(`映射 ${m.host} AAAA 同步失败`);
    if (m.enabled && m.state === 'no-wan') warnings.push(`映射 ${m.host} 没有可用入口线路`);
  }

  return {
    generatedAt: new Date().toISOString(),
    hostname: os.hostname(),
    state,
    line,
    wildcard,
    mappingDns,
    mappings,
    cfPublicEntries,
    apps,
    cf: {
      activeTunnel: readText('/etc/cloudflared/active').trim() || null,
      imported: apps.filter(a => a.source === 'cf-tunnel').length,
      lastSync: state.cfSync || null
    },
    firewall,
    cert,
    tailscale,
    backups,
    istore: istoreStatus,
    service: {
      proxyListening: hasPort('18443'),
      panelPort: PANEL_PUBLIC_PORT,
      publicEntries: [
        ...mappings.filter(m => m.enabled).map(m => m.url),
        ...cfPublicEntries.map(e => e.url)
      ]
    },
    warnings
  };
}

function isPrivateBackendHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost') return true;
  if (net.isIPv4(h)) {
    const a = h.split('.').map(Number);
    return a[0] === 127 || a[0] === 10 ||
      (a[0] === 172 && a[1] >= 16 && a[1] <= 31) ||
      (a[0] === 192 && a[1] === 168) ||
      (a[0] === 169 && a[1] === 254);
  }
  if (net.isIPv6(h)) {
    return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:');
  }
  return false;
}

function normalizeBackend(value) {
  let raw = String(value || '').trim();
  if (!raw) throw new Error('后端地址不能为空');
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
  if (/[\s;{}"$\\]/.test(raw)) throw new Error('后端地址含不支持的字符');
  let u;
  try { u = new URL(raw); } catch { throw new Error('后端地址格式不正确'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('后端只支持 http/https');
  if (u.username || u.password) throw new Error('后端地址不能包含账号密码');
  if (!isPrivateBackendHost(u.hostname)) throw new Error('后端必须是本机/局域网私有地址');
  u.hash = '';
  return u.href;
}

function normalizeMappingInput(input, state, existingId) {
  const hostRaw = String(input.host || (input.label ? `${input.label}.${state.domain}` : '')).trim().toLowerCase();
  if (!hostRaw) throw new Error('请填写子域名或完整域名');
  if (!(hostRaw === state.domain || hostRaw.endsWith('.' + state.domain))) {
    throw new Error(`域名必须属于 ${state.domain} 或 *.${state.domain}`);
  }
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(hostRaw)) {
    throw new Error('域名格式不正确');
  }
  const name = String(input.name || hostRaw).replace(/[\r\n]/g, ' ').trim();
  if (!name || name.length > 100) throw new Error('映射名称不能为空且不能超过 100 字');
  const backend = normalizeBackend(input.backend);
  const wanMode = MAPPING_MODES.includes(input.wanMode) ? input.wanMode : 'inherit';
  const enabled = input.enabled !== false;
  if (state.mappings.some(m => m.host === hostRaw && m.id !== existingId)) {
    throw new Error('该域名已有映射');
  }
  return { host: hostRaw, name, backend, wanMode, enabled };
}

function normalizeAppInput(input) {
  const name = String(input.name || '').replace(/[\r\n]/g, ' ').trim();
  if (!name) throw new Error('应用名称不能为空');
  if (name.length > 80) throw new Error('应用名称不能超过 80 字');
  const url = input.url ? String(input.url).trim() : '';
  const internalUrl = input.internalUrl ? String(input.internalUrl).trim() : url;
  for (const v of [url, internalUrl]) {
    if (v && !/^https?:\/\//i.test(v)) throw new Error('应用地址必须是 http:// 或 https://');
  }
  let ports = [];
  if (Array.isArray(input.ports)) ports = input.ports;
  else if (typeof input.ports === 'string') ports = input.ports.split(/[,\s]+/).filter(Boolean);
  ports = ports.map(Number).filter(p => Number.isInteger(p) && p >= 1 && p <= 65535);
  return normalizeCustomApp({
    id: uniqueId('custom'),
    name,
    group: String(input.group || '自定义').trim() || '自定义',
    desc: String(input.desc || '自定义应用/服务').replace(/[\r\n]/g, ' ').trim(),
    url: url || null,
    internalUrl: internalUrl || null,
    ports
  });
}

async function saveMapping(input) {
  const old = loadState();
  const existingId = input && input.id ? String(input.id) : null;
  if (existingId && !old.mappings.some(m => m.id === existingId)) throw new Error('映射不存在');
  const norm = normalizeMappingInput(input, old, existingId);
  const next = { ...old, mappings: old.mappings.map(m => ({ ...m })) };
  if (existingId) {
    const i = next.mappings.findIndex(m => m.id === existingId);
    next.mappings[i] = { ...next.mappings[i], ...norm };
  } else {
    next.mappings.push({ id: uniqueId('m'), ...norm });
  }
  saveState(next);
  const applied = applyMappings(next);
  if (!applied.ok) {
    saveState(old);
    applyMappings(old);
    throw new Error(`代理配置校验失败：${applied.error || applied.stage}`);
  }
  const mappingDns = await syncMappings(true).catch(e => ({ error: e.message }));
  return { ok: true, state: next, mappings: getStatus().mappings, mappingDns };
}

async function removeMapping(id) {
  const old = loadState();
  if (!old.mappings.some(m => m.id === id)) throw new Error('映射不存在');
  const next = { ...old, mappings: old.mappings.filter(m => m.id !== id) };
  saveState(next);
  const applied = applyMappings(next);
  if (!applied.ok) {
    saveState(old);
    applyMappings(old);
    throw new Error(`代理配置重载失败：${applied.error || applied.stage}`);
  }
  const mappingDns = await syncMappings(true).catch(e => ({ error: e.message }));
  return { ok: true, mappingDns };
}

async function setGlobalWanMode(mode) {
  if (!WAN_MODES.includes(mode)) throw new Error('线路模式不合法');
  const state = loadState();
  state.globalWanMode = mode;
  saveState(state);
  const mappingDns = await syncMappings(true).catch(e => ({ error: e.message }));
  return { ok: true, globalWanMode: mode, mappingDns };
}

function mappingUrl(host) {
  return `https://${host}:18443/`;
}

function dupRuleForApp(app, port, zone, proto) {
  return getFirewallInfo().rules.find(r =>
    r.managed && r.name === `应用引用: ${app.name} ${port}` && r.src.split(/\s+/).includes(zone) &&
    r.proto.split(/\s+/).includes(proto) && String(r.port) === String(port)
  );
}

async function handleAction(action, body) {
  if (action === 'sync-dns') {
    const ddns = run('/mnt/data/v6-access/ddns-v6.sh', [], 35000);
    const mappingDns = await syncMappings(true).catch(e => ({ error: e.message }));
    return {
      ok: ddns.ok && !mappingDns.error,
      error: !ddns.ok ? (ddns.err || ddns.out || '通配 AAAA 同步失败') : (mappingDns.error || ''),
      ddns,
      mappingDns
    };
  }
  if (action === 'reload-proxy') {
    const test = nginxTest();
    if (!test.ok) return { ok: false, error: test.err || test.out };
    const apply = applyMappings(loadState());
    return { ok: apply.ok, ...apply };
  }
  if (action === 'refresh-lines') {
    const r = run('/usr/bin/wan-scheduler.sh', [], 20000);
    return { ok: r.ok, output: r.out.slice(-1000), error: r.err.slice(-1000) };
  }
  throw new Error('未知操作');
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/status') {
      return sendJson(res, 200, getStatus());
    }
    if (req.method === 'GET' && u.pathname === '/api/discover') {
      return sendJson(res, 200, { ok: true, listening: listeningServices() });
    }
    if (req.method === 'GET' && u.pathname === '/api/cf/ingress') {
      return sendJson(res, 200, await getCfIngress());
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      return serveFile(res, path.join(PANEL_DIR, 'index.html'));
    }
    if (req.method === 'GET' && (u.pathname === '/app.js' || u.pathname === '/style.css')) {
      return serveFile(res, path.join(PANEL_DIR, u.pathname.slice(1)));
    }
    if (req.method === 'GET' && u.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'POST' && u.pathname.startsWith('/api/actions/')) {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = await handleAction(u.pathname.slice('/api/actions/'.length), body);
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (req.method === 'POST' && u.pathname === '/api/apps') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const app = normalizeAppInput(await readJsonBody(req));
      const state = loadState();
      state.customApps.push(app);
      saveState(state);
      return sendJson(res, 200, { ok: true, app });
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/api/apps/')) {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const id = decodeURIComponent(u.pathname.slice('/api/apps/'.length));
      const state = loadState();
      state.customApps = state.customApps.filter(a => a.id !== id);
      saveState(state);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/cf/sync') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = await syncCfApps();
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/mappings') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = await saveMapping(await readJsonBody(req));
      return sendJson(res, 200, result);
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/api/mappings/')) {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const id = decodeURIComponent(u.pathname.slice('/api/mappings/'.length));
      const result = await removeMapping(id);
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/wan/policy') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = await setGlobalWanMode(body.globalWanMode);
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/firewall/rules') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = createRule(await readJsonBody(req));
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/api/firewall/rules/')) {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const section = decodeURIComponent(u.pathname.slice('/api/firewall/rules/'.length));
      const result = deleteRule(section);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/firewall/toggle') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = toggleRule(String(body.section || ''), body.enabled !== false);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/firewall/from-app') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const state = loadState();
      const apps = allApps(state);
      const app = apps.find(a => a.id === body.appId);
      if (!app) throw new Error('应用不存在');
      const port = Number(body.port || (app.ports && app.ports[0]));
      if (!Number.isInteger(port) || !(app.ports || []).includes(port)) throw new Error('该应用没有这个端口');
      const zone = ['wan', 'usb5g'].includes(body.zone) ? body.zone : 'wan';
      const proto = ['tcp', 'udp'].includes(body.proto) ? body.proto : 'tcp';
      const existing = dupRuleForApp(app, port, zone, proto);
      if (existing) return sendJson(res, 200, { ok: true, duplicate: true, rule: existing });
      const result = createRule({
        name: `应用引用: ${app.name} ${port}`,
        zone,
        proto,
        port,
        family: 'ipv6',
        enabled: true
      });
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/backups') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = createBackup(body.label || '');
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/backups/restore') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = await restoreBackup(body.name);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/backups/delete') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = deleteBackup(body.name);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/istore/check') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = await istore.checkIstore();
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/istore/verify') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = await istore.verifyIstore();
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/istore/repair') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = await istore.repairIstore();
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/istore/backups') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = istore.createBackup(body.label || '');
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/istore/backups/delete') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = istore.deleteBackup(body.name);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/istore/backups/restore') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const body = await readJsonBody(req);
      const result = istore.restoreBackup(body.name);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && u.pathname === '/api/diagnostics/check') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      return sendJson(res, 200, basicChecks());
    }
    if (req.method === 'POST' && u.pathname === '/api/diagnostics/repair') {
      if (!csrfOk(req)) return sendJson(res, 403, { ok: false, error: 'CSRF header required' });
      const result = await repair();
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (e) {
    console.error('[v6-panel]', e);
    return sendError(res, 500, e);
  }
});

function serveFile(res, file) {
  let data;
  try { data = fs.readFileSync(file); } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP
  });
  res.end(data);
}

ensureState();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`[v6-panel] listening on 127.0.0.1:${PORT}`);
  setTimeout(() => syncMappings().catch(e => console.error('[v6-panel] mapping dns:', e.message)), 1500);
  setInterval(() => syncMappings().catch(e => console.error('[v6-panel] mapping dns:', e.message)), 60000);
  // Refresh the CF ingress list saved in state.json after every boot. The
  // tunnel itself is live in Cloudflare; this keeps the panel's mapping view
  // and cfSync metadata in sync without requiring a manual click.
  setTimeout(() => syncCfApps()
    .then(r => console.log(`[v6-panel] CF ingress synced: ${r.imported} entries (${r.source})`))
    .catch(e => console.error('[v6-panel] CF ingress sync:', e.message)), 4000);
});
