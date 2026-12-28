import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import {
  ROOT, db, getSetting, setSetting, audit, listAudit, listCategories, saveCategory, deleteCategory, moveItemsToCategory,
  listItems, getItem, saveItem, deleteItem, RULE_TYPES, newId,
  listDevicePolicies, saveDevicePolicy, deleteDevicePolicy, getDevicePolicy,
  listDeviceItemPolicies, saveDeviceItemPolicy, deleteDeviceItemPolicy,
  listDeviceGroupPolicies, saveDeviceGroupPolicy, deleteDeviceGroupPolicy,
  listDeviceLabels, saveDeviceLabel,
} from './lib/db.mjs';
import { openbox, openboxPassword, openboxKernelInfo, openboxMeta, OpenBoxError } from './lib/openbox.mjs';
import {
  computeOverlay, applyOverlay, rollbackOverlay, overlayStatus, listConfigSnapshots, canonical,
} from './lib/overlay.mjs';
import {
  getDiscovery, getIndex, invalidateIndex, registrableDomain, lookupHost, discoveryResetState,
  getLiveConnectionState, getDeviceAccessHistory, startConnectionSampler,
} from './lib/discovery.mjs';
import { runAiSearch, isAiBusy } from './lib/ai-search.mjs';
import {
  getAutoCollectStatus, runAutoCollect, setAutoCollectEnabled, scheduleCollectFromDiscovery, startAutoCollector,
} from './lib/auto-collect.mjs';
import {
  getCollectionAiStatus, getCollectionAiJob, getCollectionAiReport, setCollectionAiEnabled,
  startCollectionAiJob, startCollectionAiScheduler,
} from './lib/collection-ai.mjs';
import { engineConflictAudit } from './lib/engine-conflicts.mjs';
import { importToEngine, writeImportMeta, IMPORT_META_DIR, engineLabel } from './lib/engine-import.mjs';
import { syncAllOpenBoxGroups } from './lib/engine-groups.mjs';
import {
  getFallbackState, refreshGithubAccel, selectGithubAccel, setGithubAccelEnabled,
  flushDnsmasqCache, startGithubAccel,
} from './lib/github-accel.mjs';

const PORT = Number(process.env.SPLM_PORT || 3037);
const HOST = process.env.SPLM_HOST || '0.0.0.0';
const PUBLIC = path.join(ROOT, 'public');
const DIRECT = '直连';
const REJECT = '拒绝';
const COOKIE = 'splm_session';
const SESSION_TTL_MS = 12 * 3600 * 1000;
const sessions = new Map();
const startedAt = Date.now();
let kernelSwitchBusy = false;
let openboxStatusCache = { at: 0, value: null };
let engineConflictCache = { key: '', at: 0, value: null };
let engineImportBusy = false;
const aiJobs = new Map();
let aiRunningJobId = '';
const AI_QUERY_MAX_LENGTH = 160;
const AI_JOB_TTL_MS = 10 * 60 * 1000;
const MAX_DEVICE_EXCEPTIONS = 20;

function aiJobView(job) {
  return {
    id: job.id,
    query: job.query,
    status: job.status,
    startedAt: job.startedAt,
    elapsedMs: Math.max(0, (job.finishedMs || Date.now()) - job.startedMs),
    result: job.result || undefined,
    error: job.error || undefined,
  };
}

function startAiJob(query) {
  if (aiRunningJobId) return { busy: true, jobId: aiRunningJobId };
  if (isAiBusy()) return { busy: true, jobId: '' };
  const id = crypto.randomUUID();
  const job = {
    id, query, status: 'running', startedAt: new Date().toISOString(), startedMs: Date.now(),
    finishedMs: 0, result: null, error: null,
  };
  aiJobs.set(id, job);
  aiRunningJobId = id;
  setImmediate(() => {
    Promise.resolve()
      .then(() => runAiSearch({ query, categories: listCategories() }))
      .then((result) => {
        const { sessionId, ...safeResult } = result;
        job.status = 'done';
        job.result = safeResult;
        job.finishedMs = Date.now();
        log('ai search done', id, job.finishedMs - job.startedMs + 'ms');
      })
      .catch((e) => {
        job.status = 'error';
        job.finishedMs = Date.now();
        job.error = { code: e?.code || 'ai-failed', message: e?.message || String(e) };
        log('ai search failed', id, job.error.code, job.error.message.slice(0, 300));
      })
      .finally(() => {
        if (aiRunningJobId === id) aiRunningJobId = '';
        const t = setTimeout(() => aiJobs.delete(id), AI_JOB_TTL_MS);
        if (typeof t.unref === 'function') t.unref();
      });
  });
  return { job };
}

async function openboxServiceStatusCached() {
  const now = Date.now();
  if (now - openboxStatusCache.at < 5000) return openboxStatusCache.value;
  const value = await openbox.getServiceStatus().catch(() => null);
  openboxStatusCache = { at: now, value };
  return value;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// Auto-login token for the LuCI admin iframe.  The LuCI view reads this
// root-only file and embeds /api/sso?token=...; the token is a random bearer
// secret, not the Open-Box password.
const SSO_TOKEN_FILE = process.env.SPLM_SSO_TOKEN_FILE || '/var/run/splm-sso.token';
const SSO_TOKEN = crypto.randomBytes(24).toString('hex');
try {
  fs.writeFileSync(SSO_TOKEN_FILE, SSO_TOKEN + '\n', { mode: 0o600 });
  fs.chmodSync(SSO_TOKEN_FILE, 0o600);
} catch (e) {
  log('sso token file write failed', e.message);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function bearerToken(req) {
  const m = /^Bearer\s+([0-9a-f]{32,128})$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1].toLowerCase() : '';
}

function authToken(req) {
  return parseCookies(req)[COOKIE] || bearerToken(req) || '';
}

function isAuthed(req) {
  const token = authToken(req);
  if (!token) return false;
  const s = sessions.get(token);
  if (!s) return false;
  if (s.expires < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function isSecureRequest(req) {
  if (req && req.socket && req.socket.encrypted) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function issueSession(res, req) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { at: Date.now(), expires: Date.now() + SESSION_TTL_MS });
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
  return token;
}

function clearSession(req, res) {
  const token = authToken(req);
  if (token) sessions.delete(token);
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function uciGet(key) {
  try {
    return execFileSync('uci', ['-q', 'get', key], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch {
    return '';
  }
}

function scanProcesses() {
  const hits = [];
  try {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
        if (!cmd) continue;
        let comm = '';
        let exe = '';
        try { comm = fs.readFileSync(`/proc/${name}/comm`, 'utf8').trim(); } catch {}
        try { exe = fs.readlinkSync(`/proc/${name}/exe`); } catch {}
        hits.push({ pid: Number(name), cmd, comm, exe });
      } catch {}
    }
  } catch {}
  return hits;
}

function isShellProcess(p) {
  // Shell/script wrappers contain the engine names in their -c arguments.
  // Only the real engine binaries should count as a running data plane.
  return /^(sh|ash|dash|bash|busybox|grep|awk|sed|node|ruby|lua|uci|logger)$/i.test(String(p?.comm || ''));
}

function openboxKernelRunning(procs) {
  return procs.some((p) => {
    if (isShellProcess(p)) return false;
    if (/\/opt\/open-box\/bin\/(sing-box|mihomo)(?:\s|$)/.test(p.cmd || '')) return true;
    return /\/opt\/open-box\/bin\/(sing-box|mihomo)$/.test(p.exe || '');
  });
}

function countConfigSections(file, type) {
  try {
    const re = new RegExp('^\\s*config\\s+' + type + '\\b');
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => re.test(line)).length;
  } catch {
    return 0;
  }
}

function engineStatus(procs) {
  const has = (re) => procs.some((p) => !isShellProcess(p) && re.test(p.cmd));
  const openclashInstalled = fs.existsSync('/etc/openclash');
  const openclashEnabled = uciGet('openclash.config.enable') === '1';
  let openclashConfigs = 0;
  try {
    openclashConfigs = fs.readdirSync('/etc/openclash/config').filter((f) => /\.(ya?ml|conf)$/i.test(f)).length;
  } catch {}
  const passwallInstalled = fs.existsSync('/etc/init.d/passwall');
  const passwallEnabled = uciGet('passwall.@global[0].enabled') === '1';
  const passwallNodes = countConfigSections('/etc/config/passwall', 'nodes');
  const passwallTcp = uciGet('passwall.@global[0].tcp_node');
  const passwallUdp = uciGet('passwall.@global[0].udp_node');
  const passwallSelected = Boolean(
    (passwallTcp && passwallTcp !== 'nil') || (passwallUdp && passwallUdp !== 'nil'),
  );
  const passwallRunning = has(/\/tmp\/etc\/passwall2?(?:\/|\b)/i);
  const ssrInstalled = fs.existsSync('/etc/init.d/shadowsocksr');
  const ssrGlobal = uciGet('shadowsocksr.@global[0].global_server');
  const ssrNodes = countConfigSections('/etc/config/shadowsocksr', 'servers');
  const ssrEnabled = Boolean(ssrInstalled && ssrGlobal && ssrGlobal !== 'nil');
  const ssrRunning = has(/(?:\/var\/etc\/ssrplus(?:\/|\b))|(?:^|\/)(?:ssr-redir|ssr-local|ssr-server)(?:\s|$)/i);
  return {
    openclash: {
      id: 'openclash', name: 'OpenClash', installed: openclashInstalled, enabled: openclashEnabled,
      running: procs.some((p) => {
        if (isShellProcess(p)) return false;
        const cmd = p.cmd || '';
        const exe = p.exe || '';
        if (/\/openclash\/[^\s]*\/(?:clash|clash_meta)(?:\s|$)/.test(cmd)) return true;
        if (/(?:^|\/)(?:clash_meta)(?:\s|$)/.test(cmd) && /openclash/i.test(cmd)) return true;
        return /\/openclash\/.*\/(?:clash|clash_meta)$/.test(exe);
      }), configs: openclashConfigs,
      usable: openclashInstalled && openclashEnabled && openclashConfigs > 0,
      capabilities: { devicePolicy: true, deviceItemPolicy: true, auto: true },
      adapter: 'pending',
      importAdapter: 'ready',
    },
    passwall: {
      id: 'passwall', name: 'Passwall', installed: passwallInstalled, enabled: passwallEnabled,
      running: passwallRunning, nodes: passwallNodes,
      usable: passwallInstalled && passwallEnabled && passwallNodes > 0 && passwallSelected,
      capabilities: { devicePolicy: true, deviceItemPolicy: false, auto: true },
      adapter: 'pending',
      importAdapter: 'ready',
    },
    shadowsocksr: {
      id: 'shadowsocksr', name: 'ShadowSocksR Plus+', installed: ssrInstalled,
      enabled: ssrEnabled, running: ssrRunning, nodes: ssrNodes,
      usable: ssrInstalled && ssrEnabled && ssrNodes > 0,
      capabilities: { devicePolicy: true, deviceItemPolicy: false, auto: false },
      adapter: 'pending',
      importAdapter: 'ready',
    },
  };
}

function activeEngineFrom(procs, openboxRunning, engines) {
  const ids = [];
  if (openboxRunning) ids.push('openbox');
  for (const id of ['openclash', 'passwall', 'shadowsocksr']) if (engines[id]?.running) ids.push(id);
  if (!ids.length) return '';
  return ids.length === 1 ? ids[0] : 'conflict';
}

function activeEngineNow() {
  const procs = scanProcesses();
  const openboxRunning = openboxKernelRunning(procs);
  return activeEngineFrom(procs, openboxRunning, engineStatus(procs));
}

function engineConflictAuditCached(engines, activeEngine, openboxRunning) {
  const flags = {};
  for (const id of ['openclash', 'passwall', 'shadowsocksr']) {
    const e = engines[id] || {};
    flags[id] = [!!e.installed, !!e.enabled, !!e.running];
  }
  const key = JSON.stringify({ activeEngine, openboxRunning, flags });
  if (engineConflictCache.key === key && Date.now() - engineConflictCache.at < 15000) {
    return engineConflictCache.value;
  }
  const value = engineConflictAudit({ engines, activeEngine, openboxRunning });
  engineConflictCache = { key, at: Date.now(), value };
  return value;
}

function readImportMeta(engine) {
  try { return JSON.parse(fs.readFileSync(path.join(IMPORT_META_DIR, `${engine}.json`), 'utf8')); } catch { return null; }
}

function readOpenBoxGroupsReport() {
  try { return JSON.parse(fs.readFileSync(path.join(IMPORT_META_DIR, 'openbox-groups.json'), 'utf8')); } catch { return null; }
}

function openboxImportMeta(result) {
  const s = result?.summary || {};
  const noop = Boolean(result?.noop);
  const counts = s && typeof s === 'object'
    ? {
      enabledItems: s.enabledItems, targetGroups: s.targetGroups,
      devicePolicies: s.devicePolicies, deviceRules: s.deviceRules,
      deviceItemPolicies: s.deviceItemPolicies, deviceItemRules: s.deviceItemRules,
      routeRules: s.routeRules, dnsRules: s.dnsRules, autoGroups: s.autoGroups,
      nodesAdded: s.nodesAdded, nodesTotal: s.nodesTotal,
    }
    : {};
  return {
    ok: true,
    summary: noop
      ? 'OpenBox 已是最新，无需应用'
      : `已应用到 OpenBox：${s.routeRules ?? 0} 条路由规则、${s.dnsRules ?? 0} 条 DNS 规则、${s.nodesAdded ?? 0} 个按需节点`,
    warnings: result?.warnings || [],
    notes: noop ? ['没有需要应用的更改'] : [],
    counts,
    snapshotId: result?.snapshotId ?? null,
    files: ['/opt/open-box/etc/config.json'],
    backupDir: null,
    noop,
  };
}

async function buildState() {
  const state = await overlayStatus();
  let kernel = openboxKernelInfo();
  let meta = openboxMeta();
  const procs = scanProcesses();
  const engines = engineStatus(procs);
  const running = openboxKernelRunning(procs);
  const activeEngine = activeEngineFrom(procs, running, engines);
  const obService = await openboxServiceStatusCached();
  const pendingRestart = obService?.pendingRestart || { pending: false, details: [], reasons: [] };
  const engineAudit = engineConflictAuditCached(engines, activeEngine, running);
  const engineImports = {
    openbox: readImportMeta('openbox'),
    openclash: readImportMeta('openclash'),
    passwall: readImportMeta('passwall'),
    shadowsocksr: readImportMeta('shadowsocksr'),
  };
  const openboxGroups = readOpenBoxGroupsReport();
  return {
    ok: state.ok,
    at: new Date().toISOString(),
    activeEngine,
    engineAudit,
    engineImports,
    openboxGroups,
    openbox: {
      kernel,
      meta,
      running,
      service: obService,
      deploy: null,
      // 使用 OpenBox 面板的实时状态。当前配置允许 redirect 或 TUN；
      // 7892 的 redirect 防火墙由独立守护按真实监听状态同步。
      pendingRestart,
    },
    engines: {
      openbox: {
        id: 'openbox', name: 'Open-Box', active: running, running,
        installed: true, enabled: true, usable: running,
        capabilities: { devicePolicy: true, deviceItemPolicy: true, auto: true },
        adapter: 'ready',
        importAdapter: 'ready',
        kernel: kernel.kernel, singbox: kernel.singbox, mihomo: kernel.mihomo,
      },
      ...engines,
    },
    pending: state.pending,
    drift: state.drift,
    errors: state.errors,
    warnings: state.warnings,
    summary: state.summary,
    baseSource: state.baseSource,
    library: {
      categories: listCategories().length,
      items: listItems().length,
      enabled: listItems().filter((i) => i.enabled !== 0 && i.enabled !== false).length,
    },
    lastApplyAt: getSetting('overlay_applied_at', ''),
    lastAppliedHash: state.appliedFingerprint || '',
    snapshots: listConfigSnapshots(8),
  };
}

function sanitizeItemBody(body) {
  const targetMode = String(body.target_mode || 'group');
  const allowedModes = ['policy', 'group', 'node', 'direct', 'reject', 'auto_all', 'auto_sub', 'category'];
  if (!allowedModes.includes(targetMode)) throw new Error('无效的目标模式');
  const kind = String(body.kind || 'app');
  if (!['app', 'ranking', 'auto-collect'].includes(kind)) throw new Error('无效的规则权级');
  const categoryId = String(body.category_id || '');
  const category = listCategories().find((c) => c.id === categoryId);
  if (category && category.virtual_kind) {
    throw new Error('该分组是附加标记视图，不能作为主分类；请选择具体子分组并勾选“本人常用”');
  }
  const name = String(body.name || '').trim();
  if (!name) throw new Error('应用名称不能为空');
  const rules = [];
  for (const r of Array.isArray(body.rules) ? body.rules : []) {
    let type = String(r.type || '').trim();
    const aliases = {
      domain_suffix: 'domainSuffix', domain_keyword: 'domainKeyword', ip_cidr: 'ipCidr',
      domainSuffix: 'domainSuffix', domainKeyword: 'domainKeyword', ipCidr: 'ipCidr',
      domain: 'domain', port: 'port', geosite: 'geosite', geoip: 'geoip', ruleset: 'ruleset', ruleUrl: 'ruleUrl',
    };
    type = aliases[type] || type;
    let value = String(r.value || '').trim();
    if (!RULE_TYPES.includes(type) || !value) continue;
    if ((type === 'geosite' || type === 'geoip') && value.startsWith(type + '-')) value = value.slice(type.length + 1);
    if (type === 'domain') value = value.toLowerCase();
    if (type === 'domainSuffix') value = value.toLowerCase().replace(/^\./, '');
    rules.push({ type, value });
  }
  if (!rules.length) throw new Error('至少需要一条匹配规则');
  let targetValue = String(body.target_value || '').trim();
  let targetSubscription = String(body.target_subscription || '');
  if (targetMode === 'category') {
    targetValue = '';
    targetSubscription = '';
    if (!effectiveCategoryTargetRow(categoryId, listCategories())) {
      throw new Error('当前分组及其父分组还没有设置组默认目标；请先设置组默认目标或选择具体目标');
    }
  } else {
    if (targetMode === 'direct') targetValue = DIRECT;
    if (targetMode === 'reject') targetValue = REJECT;
    if (targetMode === 'policy' || targetMode === 'group' || targetMode === 'node') {
      if (!targetValue) throw new Error('请选择代理目标');
    }
    if (targetMode === 'auto_sub' && !targetSubscription) throw new Error('请选择自动优选的订阅');
  }
  return {
    id: body.id || undefined,
    category_id: categoryId,
    name,
    kind,
    icon: body.icon || '',
    description: body.description || '',
    priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 100,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
    favorite: body.favorite === true || body.favorite === 1 || body.favorite === '1' ? 1 : 0,
    force_global: body.force_global === true || body.force_global === 1 || body.force_global === '1' ? 1 : 0,
    target_mode: targetMode,
    target_value: targetValue,
    target_scope: String(body.target_scope || ''),
    target_subscription: targetSubscription,
    rules,
  };
}

function normalizeDeviceSource(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('/')) {
    const [ip, bits] = s.split('/');
    const v = net.isIP(ip);
    if (!v) return '';
    const n = Number(bits);
    if (!Number.isInteger(n) || n < 0 || n > (v === 6 ? 128 : 32)) return '';
    return `${ip}/${n}`;
  }
  const v = net.isIP(s);
  if (v === 4) return `${s}/32`;
  if (v === 6) return `${s}/128`;
  return '';
}

function isLanIPv4(ip) {
  const parts = String(ip || '').trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168);
}

function normalizeMacAddress(raw) {
  const m = String(raw || '').trim().toLowerCase().replace(/-/g, ':');
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) ? m : '';
}

function targetSignature(mode, value, subscription = '') {
  const m = String(mode || 'policy');
  if (['direct', 'reject', 'auto_all'].includes(m)) return m;
  if (m === 'auto_sub') return 'auto_sub:' + String(subscription || '');
  return m + ':' + String(value || '');
}

function deviceBaseTargetSignature(deviceKey) {
  const p = getDevicePolicy(deviceKey);
  if (!p || p.mode === 'follow') return '';
  return targetSignature(p.mode, p.outbound, p.outbound);
}

function assertExceptionDiffersFromBase(deviceKey, mode, value, subscription = '') {
  const base = deviceBaseTargetSignature(deviceKey);
  if (base && base === targetSignature(mode, value, subscription)) {
    throw new Error('例外目标不能与设备基础策略相同，请选择不同的目标');
  }
}

function countDeviceExceptions(deviceKey) {
  const items = listDeviceItemPolicies().filter((p) => p.device_key === deviceKey).length;
  const groups = listDeviceGroupPolicies().filter((p) => p.device_key === deviceKey).length;
  return { items, groups, total: items + groups };
}

function assertDeviceExceptionCapacity(deviceKey, addCount) {
  if (addCount <= 0) return;
  const total = countDeviceExceptions(deviceKey).total;
  if (total + addCount > MAX_DEVICE_EXCEPTIONS) {
    throw new Error(`每个设备最多 ${MAX_DEVICE_EXCEPTIONS} 个应用库组/应用库例外（当前 ${total} 个，本次新增 ${addCount} 个）`);
  }
}

function sanitizeDevicePolicy(body, key) {
  if (!key) throw new Error('缺少设备标识');
  const mode = String(body.mode || 'follow').trim();
  const allowed = ['follow', 'direct', 'reject', 'policy', 'group', 'node', 'auto_all', 'auto_sub'];
  if (!allowed.includes(mode)) throw new Error('无效的设备策略模式');
  let outbound = String(body.outbound || '').trim();
  if (['follow', 'direct', 'reject', 'auto_all'].includes(mode)) outbound = '';
  if (['policy', 'group', 'node', 'auto_sub'].includes(mode) && !outbound) throw new Error('请选择设备策略目标');

  const sources = [];
  for (const raw of Array.isArray(body.sources) ? body.sources : []) {
    const s = normalizeDeviceSource(raw);
    if (s && !sources.includes(s)) sources.push(s);
  }
  const macs = [];
  for (const raw of Array.isArray(body.macs) ? body.macs : []) {
    const m = String(raw || '').trim().toLowerCase();
    if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) && !macs.includes(m)) macs.push(m);
  }
  if (!sources.length && !macs.length) throw new Error('缺少设备 IP 或 MAC');
  if (mode !== 'follow' && !sources.length) throw new Error('设备策略需要至少一个源 IP');
  return {
    device_key: key,
    name: String(body.name || '').trim().slice(0, 80),
    match_type: sources.length && macs.length ? 'both' : sources.length ? 'ip' : 'mac',
    sources,
    macs,
    mode,
    outbound,
  };
}

function sanitizeDeviceItemPolicy(body) {
  const deviceKey = String(body.device_key || '').trim();
  const itemId = String(body.item_id || '').trim();
  if (!deviceKey || !itemId) throw new Error('缺少设备或应用标识');
  if (!getItem(itemId)) throw new Error('应用不存在');
  const mode = String(body.target_mode || 'policy').trim();
  const allowed = ['policy', 'group', 'node', 'direct', 'reject', 'auto_all', 'auto_sub', 'inherit'];
  if (!allowed.includes(mode)) throw new Error('无效的目标模式');
  let targetValue = String(body.target_value || '').trim();
  let targetSubscription = String(body.target_subscription || '');
  if (mode === 'inherit') {
    targetValue = '';
    targetSubscription = '';
  } else {
    if (mode === 'direct') targetValue = DIRECT;
    if (mode === 'reject') targetValue = REJECT;
    if (mode === 'auto_all') targetValue = '';
    if (['policy', 'group', 'node'].includes(mode) && !targetValue) throw new Error('请选择代理目标');
    if (mode === 'auto_sub' && !targetSubscription) throw new Error('请选择自动优选的订阅');
    assertExceptionDiffersFromBase(deviceKey, mode, targetValue, targetSubscription);
  }

  const sources = [];
  for (const raw of Array.isArray(body.sources) ? body.sources : []) {
    const s = normalizeDeviceSource(raw);
    if (s && !sources.includes(s)) sources.push(s);
  }
  if (!sources.length) throw new Error('设备应用例外需要至少一个源 IP');
  const macs = [];
  for (const raw of Array.isArray(body.macs) ? body.macs : []) {
    const m = String(raw || '').trim().toLowerCase();
    if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) && !macs.includes(m)) macs.push(m);
  }
  return {
    device_key: deviceKey,
    item_id: itemId,
    device_name: String(body.device_name || '').trim().slice(0, 80),
    sources,
    macs,
    target_mode: mode,
    target_value: targetValue,
    target_subscription: targetSubscription,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
  };
}

function sanitizeDeviceGroupPolicy(body) {
  const deviceKey = String(body.device_key || '').trim();
  const categoryId = String(body.category_id || '').trim();
  if (!deviceKey || !categoryId) throw new Error('缺少设备或应用库组标识');
  const category = listCategories().find((c) => c.id === categoryId);
  if (!category) throw new Error('应用库组不存在');
  if (category.virtual_kind) throw new Error('附加标记视图不能作为分流例外');
  const mode = String(body.target_mode || 'policy').trim();
  const allowed = ['policy', 'group', 'node', 'direct', 'reject', 'auto_all', 'auto_sub', 'inherit'];
  if (!allowed.includes(mode)) throw new Error('无效的目标模式');
  let targetValue = String(body.target_value || '').trim();
  let targetSubscription = String(body.target_subscription || '');
  if (mode === 'inherit') {
    targetValue = '';
    targetSubscription = '';
  } else {
    if (mode === 'direct') targetValue = DIRECT;
    if (mode === 'reject') targetValue = REJECT;
    if (mode === 'auto_all') targetValue = '';
    if (['policy', 'group', 'node'].includes(mode) && !targetValue) throw new Error('请选择代理目标');
    if (mode === 'auto_sub' && !targetSubscription) throw new Error('请选择自动优选的订阅');
    assertExceptionDiffersFromBase(deviceKey, mode, targetValue, targetSubscription);
  }

  const sources = [];
  for (const raw of Array.isArray(body.sources) ? body.sources : []) {
    const s = normalizeDeviceSource(raw);
    if (s && !sources.includes(s)) sources.push(s);
  }
  if (!sources.length) throw new Error('设备应用库组例外需要至少一个源 IP');
  const macs = [];
  for (const raw of Array.isArray(body.macs) ? body.macs : []) {
    const m = String(raw || '').trim().toLowerCase();
    if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) && !macs.includes(m)) macs.push(m);
  }
  return {
    device_key: deviceKey,
    category_id: categoryId,
    device_name: String(body.device_name || '').trim().slice(0, 80),
    sources,
    macs,
    target_mode: mode,
    target_value: targetValue,
    target_subscription: targetSubscription,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
  };
}

// Bulk exception requests may carry a per-item/per-category target map:
//   targets: { "<item or category id>": { target_mode, target_value, target_subscription } }
// Without an entry, the request's top-level target is used (unified target).
function exceptionTargetFields(body, id) {
  const targets = body && body.targets && typeof body.targets === 'object' && !Array.isArray(body.targets)
    ? body.targets
    : null;
  const override = targets && Object.prototype.hasOwnProperty.call(targets, id) ? targets[id] : null;
  if (override && typeof override === 'object') {
    return {
      target_mode: override.target_mode,
      target_value: override.target_value ?? '',
      target_subscription: override.target_subscription ?? '',
    };
  }
  return {
    target_mode: body ? body.target_mode : undefined,
    target_value: body ? body.target_value : undefined,
    target_subscription: body ? body.target_subscription : undefined,
  };
}

function normalizeCategoryParent(raw, id) {
  const parentId = String(raw || '').trim();
  if (!parentId) return '';
  if (parentId === id) throw new Error('分类不能作为自己的父级');
  const cats = listCategories();
  const parent = cats.find((c) => c.id === parentId);
  if (!parent) throw new Error('父分类不存在');
  if (parent.virtual_kind) throw new Error('不能把分组挂到附加标记视图下');
  if (parent.parent_id) throw new Error('仅支持一级子分组');
  if (cats.some((c) => c.parent_id === id)) throw new Error('该分类下已有子分组，不能再设置父级');
  return parentId;
}

function effectiveCategoryTargetRow(categoryId, categories) {
  const byId = new Map((categories || []).map((c) => [c.id, c]));
  let cur = byId.get(categoryId);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.target_mode) return { ...cur, category_id: cur.id, category_name: cur.name };
    cur = cur.parent_id ? byId.get(cur.parent_id) : null;
  }
  return null;
}

function sanitizeCategoryTargetFields(body, old = null) {
  const hasMode = Object.prototype.hasOwnProperty.call(body || {}, 'target_mode');
  const hasValue = Object.prototype.hasOwnProperty.call(body || {}, 'target_value');
  const hasSubscription = Object.prototype.hasOwnProperty.call(body || {}, 'target_subscription');
  if (!hasMode && !hasValue && !hasSubscription) return null;
  const mode = String((hasMode ? body.target_mode : old?.target_mode) || '').trim();
  const allowed = ['', 'policy', 'group', 'node', 'direct', 'reject', 'auto_all', 'auto_sub'];
  if (!allowed.includes(mode)) throw new Error('无效的组默认目标模式');
  let value = String((hasValue ? body.target_value : old?.target_value) || '').trim();
  let subscription = String((hasSubscription ? body.target_subscription : old?.target_subscription) || '');
  if (!mode) return { target_mode: '', target_value: '', target_subscription: '' };
  if (mode === 'direct') value = DIRECT;
  if (mode === 'reject') value = REJECT;
  if (mode === 'auto_all') value = '';
  if (['policy', 'group', 'node'].includes(mode) && !value) throw new Error('请选择组默认目标');
  if (mode === 'auto_sub' && !subscription) throw new Error('请选择自动优选的订阅');
  return { target_mode: mode, target_value: value, target_subscription: subscription };
}

function categorySubtreeIds(id, categories) {
  const ids = new Set([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of categories || []) {
      if (c.parent_id && ids.has(c.parent_id) && !ids.has(c.id)) {
        ids.add(c.id);
        changed = true;
      }
    }
  }
  return ids;
}

function newlyOrphanedCategoryItems(categoriesBefore, categoriesAfter) {
  return listItems().filter((it) => it.target_mode === 'category').filter((it) => {
    if (!effectiveCategoryTargetRow(it.category_id, categoriesBefore)) return false;
    return !effectiveCategoryTargetRow(it.category_id, categoriesAfter);
  });
}

function staticFile(res, pathname) {
  let file = pathname === '/' ? '/index.html' : pathname;
  if (!/^\/[A-Za-z0-9._/-]+$/.test(file) || file.includes('..')) return false;
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC + path.sep) && full !== PUBLIC) return false;
  let stat;
  try { stat = fs.statSync(full); } catch { return false; }
  if (!stat.isFile()) return false;
  const ext = path.extname(full).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  };
  res.writeHead(200, {
    'Content-Type': types[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  fs.createReadStream(full).pipe(res);
  return true;
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method || 'GET';

  if (p === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'splm', version: '0.1.0', uptime: Math.floor((Date.now() - startedAt) / 1000), time: new Date().toISOString() });
  }
  if (p === '/api/sso' && method === 'GET') {
    const token = url.searchParams.get('token') || '';
    if (!SSO_TOKEN || !token || !safeEqual(token, SSO_TOKEN)) {
      return sendJson(res, 401, { error: 'bad-sso', message: '自动登录令牌无效' });
    }
    const sessionToken = issueSession(res, req);
    audit('sso', req.socket.remoteAddress || '');
    // The LuCI iframe is a third-party context for the panel host; a
    // SameSite=Lax session cookie may be stored but not sent on the SPA's
    // API calls.  Put the session token in the fragment instead so the SPA
    // can use Authorization: Bearer.  Fragments never reach the server.
    res.writeHead(302, { Location: '/#splm_sso=' + sessionToken, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/api/login' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    let expected;
    try { expected = openboxPassword(); } catch (e) {
      return sendJson(res, 503, { error: 'openbox-password-unavailable', message: e.message });
    }
    if (!body.password || !safeEqual(body.password, expected)) {
      log('login failed', req.socket.remoteAddress || '');
      await new Promise((r) => setTimeout(r, 350));
      return sendJson(res, 401, { error: 'bad-password', message: '密码错误' });
    }
    const token = issueSession(res, req);
    audit('login', req.socket.remoteAddress || '');
    return sendJson(res, 200, { ok: true, authenticated: true, token });
  }
  if (p === '/api/me') {
    return sendJson(res, 200, { authenticated: isAuthed(req), panel: 'splm', loginHint: '使用 Open-Box 面板密码登录' });
  }
  if (p === '/api/logout' && method === 'POST') {
    clearSession(req, res);
    return sendJson(res, 200, { ok: true });
  }
  if (!p.startsWith('/api/')) {
    if (staticFile(res, p)) return;
    return sendJson(res, 404, { error: 'not-found' });
  }
  if (!isAuthed(req)) return sendJson(res, 401, { error: 'unauthorized', message: '请先登录' });
  if (!['GET', 'HEAD'].includes(method) && req.headers['x-splm'] !== '1') {
    return sendJson(res, 403, { error: 'csrf', message: 'missing X-SPLM header' });
  }

  // ---- login-protected API ----
  if (method === 'POST' && p === '/api/ai/search') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const query = String(body.query || '').trim().slice(0, AI_QUERY_MAX_LENGTH);
    if (!query) return sendJson(res, 400, { ok: false, error: 'ai-query', message: '请输入要查询的应用、网站、域名或 IP' });
    const started = startAiJob(query);
    if (started.busy) {
      return sendJson(res, 409, { ok: false, error: 'ai-busy', message: '已有 AI 查询进行中，请等待完成', jobId: started.jobId });
    }
    return sendJson(res, 200, { ok: true, jobId: started.job.id, status: 'running' });
  }
  if (method === 'GET' && p.startsWith('/api/ai/search/')) {
    const id = decodeURIComponent(p.slice('/api/ai/search/'.length));
    const job = aiJobs.get(id);
    if (!job) return sendJson(res, 404, { ok: false, error: 'ai-job-not-found', message: 'AI 查询任务不存在或已过期' });
    return sendJson(res, 200, { ok: true, ...aiJobView(job) });
  }

  if (method === 'GET' && (p === '/api/collection/status' || p === '/api/auto-collect/status')) {
    return sendJson(res, 200, {
      ok: true,
      autoCollect: getAutoCollectStatus(),
      collectionAi: getCollectionAiStatus(),
    });
  }

  if (method === 'POST' && (p === '/api/collection/run' || p === '/api/auto-collect/run')) {
    try {
      const result = await runAutoCollect({ reason: 'manual', force: true });
      return sendJson(res, 200, { ok: true, result, autoCollect: getAutoCollectStatus() });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'auto-collect-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/collection/enabled') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const enabled = body.enabled === true || body.enabled === 1 || body.enabled === '1';
    try {
      return sendJson(res, 200, { ok: true, autoCollect: setAutoCollectEnabled(enabled) });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'auto-collect-toggle-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/collection-ai/status') {
    return sendJson(res, 200, { ok: true, collectionAi: getCollectionAiStatus() });
  }

  if (method === 'POST' && p === '/api/collection-ai/run') {
    let body = {};
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const started = startCollectionAiJob({
      reason: 'manual',
      force: true,
      dryRun: body.dryRun === true || body.dryRun === 1 || body.dryRun === '1',
      limit: Math.max(0, Math.min(200, Number(body.limit) || 0)),
    });
    if (!started.ok) {
      const status = started.skipped === 'busy' ? 409 : 503;
      return sendJson(res, status, { ok: false, ...started, collectionAi: getCollectionAiStatus() });
    }
    return sendJson(res, 200, { ok: true, ...started, collectionAi: getCollectionAiStatus() });
  }

  if (method === 'POST' && p === '/api/collection-ai/enabled') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const enabled = body.enabled === true || body.enabled === 1 || body.enabled === '1';
    try {
      return sendJson(res, 200, { ok: true, collectionAi: setCollectionAiEnabled(enabled) });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'collection-ai-toggle-failed', message: e.message });
    }
  }

  if (method === 'GET' && p.startsWith('/api/collection-ai/job/')) {
    const id = decodeURIComponent(p.slice('/api/collection-ai/job/'.length));
    const job = getCollectionAiJob(id);
    if (!job) return sendJson(res, 404, { ok: false, error: 'job-not-found', message: '月度 AI 任务不存在或已过期' });
    return sendJson(res, 200, { ok: true, job });
  }

  if (method === 'GET' && p === '/api/collection-ai/report') {
    return sendJson(res, 200, { ok: true, report: getCollectionAiReport(), status: getCollectionAiStatus() });
  }

  if (method === 'GET' && p === '/api/state') {
    try {
      const s = await buildState();
      return sendJson(res, 200, s);
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'state-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/catalog') {
    try {
      const ov = await computeOverlay();
      if (!ov.targetOptions) {
        return sendJson(res, 503, { ok: false, error: 'catalog-failed', message: '无法生成路由叠加预览', details: ov.errors });
      }
      return sendJson(res, 200, {
        ok: ov.ok,
        at: new Date().toISOString(),
        categories: listCategories(),
        items: listItems(),
        targets: ov.targetOptions,
        state: {
          pending: ov.pending, drift: ov.drift, errors: ov.errors, warnings: ov.warnings,
          summary: ov.summary, baseSource: ov.baseSource,
        },
        kernel: openboxKernelInfo(),
      });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'catalog-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/preview') {
    try {
      const validate = url.searchParams.get('validate') !== '0';
      const s = await computeOverlay({ validate });
      return sendJson(res, 200, {
        ok: s.errors.length === 0,
        desired: s.desired,
        fingerprint: s.fingerprint,
        appliedFingerprint: s.appliedFingerprint,
        pending: s.pending,
        drift: s.drift,
        summary: s.summary,
        warnings: s.warnings,
        errors: s.errors,
        validation: s.validation,
        baseSource: s.baseSource,
      });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'preview-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/apply') {
    try {
      let body = {};
      try { body = await readBody(req); } catch {}
      const active = activeEngineNow();
      if (active && active !== 'openbox') {
        return sendJson(res, 409, {
          ok: false, error: 'engine-active',
          message: `检测到 ${active === 'conflict' ? '多个代理引擎' : active} 正在运行；为避免与 OpenBox 叠加冲突，当前只有 OpenBox 为数据面时才允许应用 OpenBox 规则。多引擎切换适配器尚未接入。`,
        });
      }
      const result = await applyOverlay({ reason: 'manual', force: body.force === true });
      invalidateIndex();
      writeImportMeta('openbox', openboxImportMeta(result));
      await flushDnsmasqCache();
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: 'apply-failed', message: e.message, details: e.details || null });
    }
  }

  if (method === 'POST' && p === '/api/import-engine') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad-json', message: e.message }); }
    const engine = String(body.engine || '');
    if (!['openbox', 'openclash', 'passwall', 'shadowsocksr'].includes(engine)) {
      return sendJson(res, 400, { ok: false, error: 'bad-engine', message: '未知代理引擎' });
    }
    if (engineImportBusy) {
      return sendJson(res, 409, { ok: false, error: 'import-busy', message: '另一个导入任务正在进行，请稍后重试' });
    }
    engineImportBusy = true;
    try {
      if (engine === 'openbox') {
        const active = activeEngineNow();
        if (active && active !== 'openbox') {
          return sendJson(res, 409, {
            ok: false, error: 'engine-active',
            message: `检测到 ${active === 'conflict' ? '多个代理引擎' : active} 正在运行；只有 OpenBox 为数据面时才允许导入到 OpenBox。`,
          });
        }
        const result = await applyOverlay({ reason: 'import', force: false });
        invalidateIndex();
        const meta = openboxImportMeta(result);
        writeImportMeta('openbox', meta);
        audit('engine-import-openbox', meta.noop ? 'noop' : `snapshot=${result.snapshotId || ''} rules=${result.summary?.routeRules ?? 0} dns=${result.summary?.dnsRules ?? 0}`);
        return sendJson(res, 200, { ok: true, engine, result, import: meta });
      }

      const procs = scanProcesses();
      const active = activeEngineFrom(procs, openboxKernelRunning(procs), engineStatus(procs));
      if (active === 'conflict') {
        return sendJson(res, 409, { ok: false, error: 'engine-conflict', message: '检测到多个代理引擎同时运行，请先恢复单一数据面再导入规则' });
      }
      const engines = engineStatus(procs);
      const target = engines[engine];
      if (!target || !target.installed) {
        return sendJson(res, 400, { ok: false, error: 'not-installed', message: `${engineLabel(engine)} 未安装` });
      }
      if (target.running) {
        return sendJson(res, 409, { ok: false, error: 'engine-running', message: `${engineLabel(engine)} 正在运行；请先停止再导入，避免改动运行中的配置` });
      }
      const meta = await importToEngine(engine);
      audit(`engine-import-${engine}`, `${meta.summary || ''}${meta.warnings?.length ? ` warnings=${meta.warnings.length}` : ''}`);
      return sendJson(res, 200, { ok: true, engine, import: meta });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: 'import-failed', message: e.message, details: e.details || null });
    } finally {
      engineImportBusy = false;
    }
  }

  if (method === 'POST' && p === '/api/sync-openbox-groups') {
    if (engineImportBusy) {
      return sendJson(res, 409, { ok: false, error: 'import-busy', message: '另一个导入任务正在进行，请稍后重试' });
    }
    const procs = scanProcesses();
    const engines = engineStatus(procs);
    const active = activeEngineFrom(procs, openboxKernelRunning(procs), engines);
    if (active === 'conflict') {
      return sendJson(res, 409, { ok: false, error: 'engine-conflict', message: '检测到多个代理引擎同时运行；请先恢复单一数据面再同步分组' });
    }
    if (active && active !== 'openbox') {
      return sendJson(res, 409, { ok: false, error: 'engine-active', message: `当前数据面是 ${active === 'conflict' ? '多个引擎' : engineLabel(active)}，请先切回 OpenBox 再同步分组` });
    }
    for (const id of ['openclash', 'passwall', 'shadowsocksr']) {
      if (engines[id]?.running) {
        return sendJson(res, 409, { ok: false, error: 'engine-running', message: `${engineLabel(id)} 正在运行；请先停止再同步分组，避免改动运行中的配置` });
      }
    }
    engineImportBusy = true;
    try {
      const report = syncAllOpenBoxGroups();
      audit('sync-openbox-groups', `${report.summary || ''}${report.warnings?.length ? ` warnings=${report.warnings.length}` : ''}`);
      return sendJson(res, 200, { ok: true, report });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: 'group-sync-failed', message: e.message, details: e.details || null });
    } finally {
      engineImportBusy = false;
    }
  }

  if (method === 'POST' && p === '/api/rollback') {
    try {
      const body = await readBody(req);
      const active = activeEngineNow();
      if (active && active !== 'openbox') {
        return sendJson(res, 409, {
          ok: false, error: 'engine-active',
          message: `检测到 ${active === 'conflict' ? '多个代理引擎' : active} 正在运行；为避免与 OpenBox 叠加冲突，当前只有 OpenBox 为数据面时才允许回滚 OpenBox 配置。`,
        });
      }
      const result = await rollbackOverlay(body.snapshotId || null);
      invalidateIndex();
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: 'rollback-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/snapshots') {
    return sendJson(res, 200, { ok: true, snapshots: listConfigSnapshots(40) });
  }

  if (method === 'GET' && p === '/api/audit') {
    return sendJson(res, 200, { ok: true, audit: listAudit(120) });
  }

  if (p === '/api/categories' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    if (!String(body.name || '').trim()) return sendJson(res, 400, { error: 'name-required', message: '分类名称不能为空' });
    try {
      const id = body.id || newId('cat');
      const parentId = normalizeCategoryParent(body.parent_id, id);
      const target = sanitizeCategoryTargetFields(body, null) || {};
      const c = saveCategory({ ...body, ...target, id, parent_id: parentId });
      audit('category-create', c.id);
      return sendJson(res, 200, { ok: true, category: c });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-category', message: e.message });
    }
  }
  if (p.startsWith('/api/categories/') && (method === 'PUT' || method === 'PATCH')) {
    const id = decodeURIComponent(p.slice('/api/categories/'.length));
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const old = listCategories().find((c) => c.id === id);
    if (!old) return sendJson(res, 404, { error: 'not-found' });
    if (old.virtual_kind) return sendJson(res, 400, { error: 'virtual-category', message: '附加标记视图不能编辑' });
    try {
      const patch = {};
      for (const key of ['name', 'icon', 'color', 'description', 'sort', 'parent_id']) {
        if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
      }
      const targetPatch = sanitizeCategoryTargetFields(body, old);
      if (targetPatch) Object.assign(patch, targetPatch);
      if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
        patch.name = String(patch.name || '').trim();
        if (!patch.name) return sendJson(res, 400, { error: 'name-required', message: '分类名称不能为空' });
      }
      const merged = { ...old, ...patch, id };
      const parentId = normalizeCategoryParent(merged.parent_id, id);
      const parentChanged = String(merged.parent_id || '').trim() !== String(old.parent_id || '').trim();
      const applyToItems = body.apply_to_items === true || body.apply_to_items === 1 || body.apply_to_items === '1';
      let afterCategories = null;
      if (targetPatch || parentChanged || applyToItems) {
        const before = listCategories();
        afterCategories = before.map((c) => (c.id === id ? { ...c, ...merged, parent_id: parentId } : c));
        const broken = newlyOrphanedCategoryItems(before, afterCategories);
        if (broken.length) {
          return sendJson(res, 400, {
            error: 'category-default-in-use',
            message: `仍有 ${broken.length} 个应用跟随被移除的组默认目标（${broken.slice(0, 5).map((it) => it.name || it.id).join('、')}${broken.length > 5 ? ' 等' : ''}），请先为它们设置具体目标`,
          });
        }
        if (applyToItems && !effectiveCategoryTargetRow(id, afterCategories)) {
          return sendJson(res, 400, {
            error: 'category-default-missing',
            message: '该分组及其父分组还没有组默认目标，不能把组内应用切换为跟随组默认目标',
          });
        }
      }
      const c = saveCategory({ ...merged, parent_id: parentId });
      let applied = 0;
      if (applyToItems) {
        const categoriesAfter = afterCategories || listCategories();
        const subtreeIds = [...categorySubtreeIds(id, categoriesAfter)];
        const placeholders = subtreeIds.map(() => '?').join(',');
        applied = Number(db().prepare(
          `UPDATE items SET target_mode='category', target_value='', target_subscription='', updated_at=?
           WHERE enabled=1 AND category_id IN (${placeholders})`,
        ).run(new Date().toISOString(), ...subtreeIds).changes || 0);
        if (applied) audit('category-apply-default', `${id} applied=${applied}`);
      }
      audit('category-update', id);
      return sendJson(res, 200, { ok: true, category: c, applied });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-category', message: e.message });
    }
  }
  if (p.startsWith('/api/categories/') && method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/categories/'.length));
    let body = {};
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const cats = listCategories();
    const old = cats.find((c) => c.id === id);
    if (!old) return sendJson(res, 404, { error: 'not-found' });
    if (old.virtual_kind) return sendJson(res, 400, { error: 'virtual-category', message: '附加标记视图不能删除' });
    if (cats.some((c) => c.parent_id === id && c.virtual_kind)) {
      return sendJson(res, 400, { error: 'virtual-child', message: '该分组包含虚拟筛选子分组，不能删除' });
    }
    const moveTo = String(body.move_to || body.moveTo || '').trim();
    if (moveTo) {
      if (moveTo === id) return sendJson(res, 400, { error: 'bad-move-target', message: '目标分组不能是被删除的分组' });
      const target = cats.find((c) => c.id === moveTo);
      if (!target) return sendJson(res, 400, { error: 'bad-move-target', message: '目标分组不存在' });
      if (target.virtual_kind) return sendJson(res, 400, { error: 'bad-move-target', message: '不能迁移到附加标记视图' });
    }
    const subtree = categorySubtreeIds(id, cats);
    const dependent = listItems().filter((it) => it.target_mode === 'category' && subtree.has(it.category_id));
    if (dependent.length) {
      return sendJson(res, 400, {
        error: 'category-default-in-use',
        message: `该分组（含子分组）还有 ${dependent.length} 个应用使用“跟随应用库组默认目标”；请先改为具体目标或迁移后再删除`,
      });
    }
    try {
      const result = deleteCategory(id, moveTo);
      audit('category-delete', `${id}${moveTo ? ' move_to=' + moveTo : ''} moved=${result.moved} promoted=${result.promoted}`);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 500, { error: 'delete-failed', message: e.message });
    }
  }

  if (p === '/api/items' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const item = saveItem(sanitizeItemBody(body));
      invalidateIndex();
      audit('item-create', `${item.id} ${item.name}`);
      return sendJson(res, 200, { ok: true, item });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-item', message: e.message });
    }
  }
  if (p === '/api/items/bulk-category' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    const ids = Array.isArray(body.ids)
      ? body.ids.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    if (!ids.length) return sendJson(res, 400, { error: 'ids-required', message: '请选择要迁移的应用' });
    if (ids.length > 2000) return sendJson(res, 400, { error: 'too-many-ids', message: '一次最多迁移 2000 个应用' });
    const target = String(body.category_id || '').trim();
    if (target) {
      const category = listCategories().find((c) => c.id === target);
      if (!category) return sendJson(res, 400, { error: 'bad-category', message: '目标分组不存在' });
      if (category.virtual_kind) return sendJson(res, 400, { error: 'bad-category', message: '不能迁移到附加标记视图' });
    }
    try {
      const cats = listCategories();
      const broken = listItems().filter((it) => ids.includes(it.id) && it.target_mode === 'category')
        .filter((it) => !effectiveCategoryTargetRow(target, cats));
      if (broken.length) {
        return sendJson(res, 400, {
          error: 'category-default-missing',
          message: `目标分组没有可用的组默认目标，无法迁移 ${broken.length} 个“跟随应用库组默认目标”的应用（${broken.slice(0, 5).map((it) => it.name || it.id).join('、')}${broken.length > 5 ? ' 等' : ''}）`,
        });
      }
      const moved = moveItemsToCategory(ids, target);
      invalidateIndex();
      audit('item-category-bulk', `${moved}/${ids.length} -> ${target || '(未分类)'} ids=${ids.slice(0, 20).join(',')}${ids.length > 20 ? '...' : ''}`);
      return sendJson(res, 200, { ok: true, moved, requested: ids.length, category_id: target });
    } catch (e) {
      return sendJson(res, 500, { error: 'bulk-category-failed', message: e.message });
    }
  }
  if (p.startsWith('/api/items/') && (method === 'PUT' || method === 'PATCH')) {
    const id = decodeURIComponent(p.slice('/api/items/'.length));
    const old = getItem(id);
    if (!old) return sendJson(res, 404, { error: 'not-found' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const merged = { ...old, ...body, id };
      // A PATCH with only enabled is common; keep the rest.
      const item = saveItem(sanitizeItemBody(merged));
      invalidateIndex();
      audit('item-update', `${item.id} ${item.name}`);
      return sendJson(res, 200, { ok: true, item });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-item', message: e.message });
    }
  }
  if (p.startsWith('/api/items/') && method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/items/'.length));
    deleteItem(id);
    invalidateIndex();
    audit('item-delete', id);
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && p === '/api/devices') {
    try {
      const hours = Math.max(1, Math.min(168, Number(url.searchParams.get('hours') || 168)));
      const d = await getDiscovery({ hours });
      return sendJson(res, 200, { ok: true, at: d.at, devices: d.devices, index: d.index, trafficError: d.trafficError });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'devices-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/devices/register') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const ip = String(body.ip || '').trim();
      if (net.isIP(ip) !== 4) throw new Error('请填写局域网 IPv4 地址');
      if (!isLanIPv4(ip)) throw new Error('仅支持登记局域网 IPv4（10/8、172.16/12、192.168/16）');
      let found = null;
      try {
        const d = await getDiscovery({ hours: 1 });
        found = (d.devices || []).find((x) => x.ip === ip || (x.ipv4s || []).includes(ip)) || null;
      } catch {}
      const inputMac = normalizeMacAddress(body.mac);
      const policies = listDevicePolicies();
      let key = found?.key || (inputMac ? 'mac:' + inputMac : 'ip:' + ip);
      const existing = policies.find((p) => p.device_key === key)
        || policies.find((p) => (p.sources || []).includes(ip + '/32'))
        || (inputMac ? policies.find((p) => (p.macs || []).includes(inputMac)) : null)
        || (found?.mac ? policies.find((p) => (p.macs || []).includes(found.mac)) : null)
        || null;
      if (existing) key = existing.device_key;
      const mac = inputMac || found?.mac || existing?.macs?.[0]
        || (String(key).startsWith('mac:') ? String(key).slice(4) : '');
      const sources = new Set([ip + '/32']);
      const addSource = (value) => {
        const s = normalizeDeviceSource(value);
        if (s) sources.add(s);
      };
      for (const x of found?.ipv4s || []) addSource(x);
      for (const x of found?.ipv6Globals || []) addSource(x);
      if (!found) for (const x of existing?.sources || []) addSource(x);
      const macs = new Set((existing?.macs || []).map((m) => String(m).toLowerCase()));
      if (mac) macs.add(mac);
      if (found?.mac) macs.add(String(found.mac).toLowerCase());
      const typedName = String(body.name || '').trim().slice(0, 80);
      const name = typedName || existing?.name || found?.name || ip;
      // Registering a device always gives it a base policy. The default base
      // is the "all domestic" policy; an existing explicit base is preserved.
      const policy = saveDevicePolicy({
        device_key: key,
        name,
        match_type: sources.size && macs.size ? 'both' : sources.size ? 'ip' : 'mac',
        sources: [...sources],
        macs: [...macs],
        mode: existing ? existing.mode : 'policy',
        outbound: existing ? existing.outbound : '国内',
      });
      if (typedName) saveDeviceLabel(key, typedName);
      audit('device-register', `${key} ${ip} ${mac || ''} created=${existing ? 0 : 1}`);
      return sendJson(res, 200, { ok: true, device_key: key, policy, created: !existing });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: 'bad-device-register', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/device-labels') {
    try {
      return sendJson(res, 200, { ok: true, labels: listDeviceLabels() });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-labels-failed', message: e.message });
    }
  }

  if ((method === 'PUT' || method === 'PATCH') && p === '/api/device-labels') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const key = String(body.device_key || '').trim();
      const label = saveDeviceLabel(key, body.name);
      audit('device-label-set', `${key} ${label ? label.name : '(清空)'}`);
      return sendJson(res, 200, { ok: true, label });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: 'bad-device-label', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/device-policies') {
    try {
      return sendJson(res, 200, { ok: true, policies: listDevicePolicies() });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-policies-failed', message: e.message });
    }
  }

  if (p === '/api/device-policies' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const policy = saveDevicePolicy(sanitizeDevicePolicy(body, String(body.device_key || '').trim()));
      audit('device-policy-set', `${policy.device_key} ${policy.mode} ${policy.outbound}`);
      return sendJson(res, 200, { ok: true, policy });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-device-policy', message: e.message });
    }
  }

  if (p.startsWith('/api/device-policies/') && method === 'PUT') {
    const key = decodeURIComponent(p.slice('/api/device-policies/'.length));
    if (!key) return sendJson(res, 400, { error: 'bad-device-key', message: '缺少设备标识' });
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const policy = saveDevicePolicy(sanitizeDevicePolicy(body, key));
      audit('device-policy-set', `${policy.device_key} ${policy.mode} ${policy.outbound}`);
      return sendJson(res, 200, { ok: true, policy });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-device-policy', message: e.message });
    }
  }

  if (p.startsWith('/api/device-policies/') && method === 'DELETE') {
    const key = decodeURIComponent(p.slice('/api/device-policies/'.length));
    if (!key) return sendJson(res, 400, { error: 'bad-device-key', message: '缺少设备标识' });
    try {
      deleteDevicePolicy(key);
      audit('device-policy-delete', key);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-policy-delete-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/device-item-policies') {
    try {
      const deviceKey = url.searchParams.get('device_key');
      const policies = listDeviceItemPolicies();
      return sendJson(res, 200, {
        ok: true,
        policies: deviceKey ? policies.filter((x) => x.device_key === deviceKey) : policies,
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-item-policies-failed', message: e.message });
    }
  }

  if (method === 'PUT' && p === '/api/device-item-policies') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const candidate = sanitizeDeviceItemPolicy(body);
      const existingCount = listDeviceItemPolicies()
        .filter((p) => p.device_key === candidate.device_key && p.item_id === candidate.item_id).length;
      if (!existingCount) assertDeviceExceptionCapacity(candidate.device_key, 1);
      const policy = saveDeviceItemPolicy(candidate);
      audit('device-item-policy-set', `${policy.device_key} ${policy.item_id} ${policy.target_mode} ${policy.target_value}`);
      return sendJson(res, 200, { ok: true, policy });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-device-item-policy', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/device-item-policies/bulk') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const deviceKey = String(body.device_key || '').trim();
      const ids = [...new Set((Array.isArray(body.item_ids) ? body.item_ids : [])
        .map((id) => String(id || '').trim()).filter(Boolean))];
      if (!deviceKey) throw new Error('缺少设备标识');
      if (!ids.length) throw new Error('请至少选择一个应用库');
      const existingIds = new Set(listDeviceItemPolicies()
        .filter((p) => p.device_key === deviceKey).map((p) => p.item_id));
      const addCount = ids.filter((id) => !existingIds.has(id)).length;
      assertDeviceExceptionCapacity(deviceKey, addCount);
      const prepared = ids.map((itemId) => sanitizeDeviceItemPolicy({
        ...body, ...exceptionTargetFields(body, itemId), item_id: itemId,
      }));
      const policies = prepared.map((p) => saveDeviceItemPolicy(p));
      audit('device-item-policy-bulk', `${deviceKey} count=${policies.length} ids=${ids.slice(0, 20).join(',')}`);
      return sendJson(res, 200, { ok: true, policies });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-device-item-policy-bulk', message: e.message });
    }
  }

  if (method === 'DELETE' && p === '/api/device-item-policies') {
    const deviceKey = url.searchParams.get('device_key') || '';
    const itemId = url.searchParams.get('item_id') || '';
    if (!deviceKey || !itemId) return sendJson(res, 400, { error: 'bad-device-item-key', message: '缺少设备或应用标识' });
    try {
      deleteDeviceItemPolicy(deviceKey, itemId);
      audit('device-item-policy-delete', `${deviceKey} ${itemId}`);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-item-policy-delete-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/device-group-policies') {
    try {
      const deviceKey = url.searchParams.get('device_key');
      const policies = listDeviceGroupPolicies();
      return sendJson(res, 200, {
        ok: true,
        policies: deviceKey ? policies.filter((x) => x.device_key === deviceKey) : policies,
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-group-policies-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/device-group-policies/bulk') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const deviceKey = String(body.device_key || '').trim();
      const ids = [...new Set((Array.isArray(body.category_ids) ? body.category_ids : [])
        .map((id) => String(id || '').trim()).filter(Boolean))];
      if (!deviceKey) throw new Error('缺少设备标识');
      if (!ids.length) throw new Error('请至少选择一个应用库组');
      const existingIds = new Set(listDeviceGroupPolicies()
        .filter((p) => p.device_key === deviceKey).map((p) => p.category_id));
      const addCount = ids.filter((id) => !existingIds.has(id)).length;
      assertDeviceExceptionCapacity(deviceKey, addCount);
      const prepared = ids.map((categoryId) => sanitizeDeviceGroupPolicy({
        ...body, ...exceptionTargetFields(body, categoryId), category_id: categoryId,
      }));
      const policies = prepared.map((p) => saveDeviceGroupPolicy(p));
      audit('device-group-policy-bulk', `${deviceKey} count=${policies.length} ids=${ids.slice(0, 20).join(',')}`);
      return sendJson(res, 200, { ok: true, policies });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad-device-group-policy-bulk', message: e.message });
    }
  }

  if (method === 'DELETE' && p === '/api/device-group-policies') {
    const deviceKey = url.searchParams.get('device_key') || '';
    const categoryId = url.searchParams.get('category_id') || '';
    if (!deviceKey || !categoryId) return sendJson(res, 400, { error: 'bad-device-group-key', message: '缺少设备或应用库组标识' });
    try {
      deleteDeviceGroupPolicy(deviceKey, categoryId);
      audit('device-group-policy-delete', `${deviceKey} ${categoryId}`);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'device-group-policy-delete-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/discovery') {
    try {
      const hours = Math.max(1, Math.min(168, Number(url.searchParams.get('hours') || 168)));
      // “重新统计”只重新读取 OpenBox 的流量分桶，不再强制重建 geosite
      // 规则索引（那一步很重，且与统计刷新无关）。需要重建识别库时单独
      // 调用 /api/index/refresh；这里保留 force_index=1 作为兼容/显式入口。
      const forceIndex = url.searchParams.get('force_index') === '1';
      if (forceIndex) invalidateIndex();
      const d = await getDiscovery({ hours, force: forceIndex });
      const fullWindow = hours >= 24;
      // Any host still unattributed at this point is written to the two
      // collection groups with an explicit direct target (by definition it
      // was not claimed by another app group / domain / IP or custom policy).
      if (fullWindow) scheduleCollectFromDiscovery(d.unknownHosts || []);
      return sendJson(res, 200, {
        ok: true, ...d,
        ...(fullWindow ? { autoCollect: getAutoCollectStatus(), collectionAi: getCollectionAiStatus() } : {}),
      });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'discovery-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/discovery/lookup') {
    try {
      const host = String(url.searchParams.get('host') || '').trim();
      if (!host) return sendJson(res, 400, { ok: false, error: 'bad-host', message: '缺少域名或 IP' });
      const hours = Math.max(1, Math.min(720, Number(url.searchParams.get('hours') || 168)));
      const live = url.searchParams.get('live') !== '0';
      const data = await lookupHost({ host, hours, live });
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'lookup-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/discovery/live') {
    try {
      const hours = Math.max(1, Math.min(168, Number(url.searchParams.get('hours') || 2)));
      const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit') || 500)));
      const activeOnly = url.searchParams.get('active') === '1';
      return sendJson(res, 200, { ok: true, ...getLiveConnectionState({ hours, limit, activeOnly }) });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'discovery-live-failed', message: e.message });
    }
  }
  if (method === 'GET' && p === '/api/discovery/access') {
    try {
      const deviceKey = String(url.searchParams.get('device_key') || '').trim();
      const sourceIp = String(url.searchParams.get('source_ip') || '').trim();
      if (!deviceKey && !sourceIp) {
        return sendJson(res, 400, { error: 'bad-device', message: '缺少设备标识' });
      }
      const hours = Math.max(1, Math.min(720, Number(url.searchParams.get('hours') || 720)));
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50)));
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
      const q = String(url.searchParams.get('q') || '').trim();
      const data = getDeviceAccessHistory({ deviceKey, sourceIp, hours, limit, offset, q });
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'discovery-access-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/discovery/clear') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: 'bad-json', message: e.message }); }
    try {
      const restore = body.restore === true || body.restore === 1 || body.restore === '1';
      if (restore) {
        setSetting('discovery_reset_at', '');
        audit('discovery-restore', '恢复发现页完整统计窗口');
      } else {
        setSetting('discovery_reset_at', String(Date.now()));
        audit('discovery-clear', '清空发现页统计（仅本面板，从下一整点重新统计）');
      }
      return sendJson(res, 200, { ok: true, ...discoveryResetState() });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'discovery-clear-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/index/refresh') {
    try {
      invalidateIndex();
      const idx = await getIndex({ force: true });
      return sendJson(res, 200, { ok: true, at: idx.at, policies: idx.policies.length, items: Object.keys(idx.items.meta).length, warnings: idx.warnings });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'index-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/proxies') {
    try {
      const [groupsResp, proxies, scores, subscriptions, profile] = await Promise.all([
        openbox.getGroups(), openbox.getControllerProxies().catch(() => ({})),
        openbox.getNodeScores().catch(() => ({ scores: {} })), openbox.getSubscriptions().catch(() => []),
        openbox.getProfile(),
      ]);
      const groupInfo = (groupsResp.groups || []).map((g) => {
        const c = proxies[g.name] || {};
        return {
          name: g.name, id: g.id, type: g.type, mode: g.mode, kind: g.kind || '',
          enabled: g.enabled !== false, membersCount: (g.members || []).length,
          now: c.now || '', all: c.all || [], history: c.history || [],
          delay: Array.isArray(c.history) && c.history.length ? c.history[c.history.length - 1].delay : null,
          score: (scores.scores || {})[g.name]?.score ?? null,
        };
      });
      const scoreMap = scores.scores || {};
      const nodes = (groupsResp.availableNodes || []).map((n) => {
        const sc = scoreMap[n.name] || null;
        const c = proxies[n.name] || {};
        const hist = Array.isArray(c.history) ? c.history : [];
        return {
          name: n.name, region: n.region || '', subscription: n.subscription || '',
          subscriptionId: n.subscriptionId || '',
          score: sc?.score ?? null, state: sc?.state || '',
          delay: hist.length ? hist[hist.length - 1].delay : null,
          type: c.type || '',
        };
      });
      const policies = (profile.routing?.policies || []).map((p) => {
        const c = proxies[p.name] || {};
        return { name: p.name, default: p.default, rulesets: p.rulesets || [], now: c.now || '', history: c.history || [] };
      });
      const controllerGroups = Object.entries(proxies)
        .filter(([, p]) => p && ['Selector', 'URLTest', 'Fallback', 'LoadBalance'].includes(p.type))
        .map(([name, p]) => ({
          name, type: p.type, now: p.now || '', all: p.all || [], history: p.history || [],
          delay: Array.isArray(p.history) && p.history.length ? p.history[p.history.length - 1].delay : null,
        }));
      const subs = (groupsResp.subscriptions || []).map((s) => ({
        id: s.id, name: s.name,
        nodeCount: (groupsResp.availableNodes || []).filter((n) => n.subscriptionId === s.id).length,
      }));
      return sendJson(res, 200, { ok: true, groups: groupInfo, controllerGroups, nodes, policies, subscriptions: subs, scoresAt: scores.at || 0 });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'proxies-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/engines') {
    try {
      const s = await buildState();
      return sendJson(res, 200, {
        ok: true, at: s.at, activeEngine: s.activeEngine, engineAudit: s.engineAudit, engineImports: s.engineImports,
        openbox: s.openbox, engines: s.engines, logger: s.openbox.deploy,
      });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'engines-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/kernel/switch') {
    return sendJson(res, 409, {
      ok: false,
      error: 'engine-switch-disabled',
      message: '本面板不代为切换 OpenBox 内核；如需切换请使用 Open-Box 面板。redirect/TUN 两种模式均可安全运行，防火墙由独立守护同步。',
    });
  }

  if (method === 'GET' && p === '/api/summary') {
    try {
      const s = await buildState();
      return sendJson(res, 200, {
        ok: s.ok, at: s.at, activeEngine: s.activeEngine, engineAudit: s.engineAudit, engineImports: s.engineImports,
        summary: s.summary, pending: s.pending, drift: s.drift, errors: s.errors, warnings: s.warnings,
        openbox: s.openbox, engines: s.engines,
      });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'summary-failed', message: e.message });
    }
  }

  if (method === 'GET' && p === '/api/fallback') {
    try {
      return sendJson(res, 200, { ok: true, ...getFallbackState() });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'fallback-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/github-accel/enabled') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad-json', message: e.message }); }
    try {
      const state = setGithubAccelEnabled(body.enabled === true || body.enabled === 1 || body.enabled === '1');
      return sendJson(res, 200, { ok: true, ...state });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'github-accel-enabled-failed', message: e.message });
    }
  }

  if (method === 'POST' && p === '/api/github-accel/refresh') {
    let body = {};
    try { body = await readBody(req); } catch {}
    try {
      const state = await refreshGithubAccel({ force: body.force === true });
      return sendJson(res, 200, { ok: true, ...state });
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: 'github-accel-refresh-failed', message: e.message, state: getFallbackState() });
    }
  }

  if (method === 'POST' && p === '/api/github-accel/select') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad-json', message: e.message }); }
    try {
      const state = selectGithubAccel({ mode: body.mode, id: body.id });
      return sendJson(res, 200, { ok: true, ...state });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: 'github-accel-select-failed', message: e.message });
    }
  }

  return sendJson(res, 404, { error: 'not-found', path: p });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!staticFile(res, '/index.html')) sendText(res, 404, 'not found');
      return;
    }
    if (staticFile(res, url.pathname)) return;
    return sendText(res, 404, 'not found');
  } catch (e) {
    log('server error', e.stack || e.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal', message: e.message });
    else try { res.end(); } catch {}
  }
});

server.listen(PORT, HOST, () => {
  log(`Smart Proxy Control Panel listening on http://${HOST}:${PORT}`);
  log(`root=${ROOT} openbox=${process.env.OPENBOX_URL || 'http://127.0.0.1:3036'}`);
  try { db(); } catch (e) { log('db init failed', e.message); }
  try { startConnectionSampler(); } catch (e) { log('connection sampler start failed', e.message); }
  try { startGithubAccel(); } catch (e) { log('github accel start failed', e.message); }
  try { startAutoCollector(); } catch (e) { log('auto collector start failed', e.message); }
  try { startCollectionAiScheduler(); } catch (e) { log('collection AI scheduler start failed', e.message); }
});

function shutdown(signal) {
  log('shutting down', signal);
  try { server.close(); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => { log('uncaught', e.stack || e.message); });
process.on('unhandledRejection', (e) => { log('unhandledRejection', e?.stack || String(e)); });
