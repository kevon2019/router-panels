// Automatic collection of hosts that the discovery page cannot attribute to
// any existing application rule or OpenBox policy.
//
// The two "collection" categories are a safety net: every genuinely
// unrecognized IP / domain is written there with the OpenBox policy "国内"
// target (that policy group currently defaults to direct), at a very low
// precedence so normal applications, device policies and custom rules keep
// winning.  The monthly AI job (lib/collection-ai.mjs) can later promote
// individual entries to a more suitable policy.
import net from 'node:net';
import { domainToASCII } from 'node:url';
import {
  listCategories, listItems, saveCategory, saveItem, getSetting, setSetting, audit, newId,
} from './db.mjs';
import { getDiscovery, getIndex, matchHost, invalidateIndex } from './discovery.mjs';

export const AUTO_COLLECT_PRIORITY = 9000;
export const AUTO_COLLECT_KIND = 'auto-collect';
const ENABLED_KEY = 'auto_collect_enabled';
const INTERVAL_MS = Math.max(60 * 1000, Number(process.env.SPLM_AUTO_COLLECT_MS || 15 * 60 * 1000));
const IP_CATEGORY_NAMES = ['未定义IP归集', '未定义Ip归集', '未定义 ip 归集'];
const DOMAIN_CATEGORY_NAMES = ['未定义域名归集'];
// The IDs created by the original manual collection groups on this router.
const IP_CATEGORY_KNOWN_IDS = ['cat-88e7c803f8', 'auto-collect-ip'];
const DOMAIN_CATEGORY_KNOWN_IDS = ['cat-96e0899ebf', 'auto-collect-domain'];
const IP_CATEGORY_FALLBACK_ID = 'auto-collect-ip';
const DOMAIN_CATEGORY_FALLBACK_ID = 'auto-collect-domain';
const MAX_ADD_PER_RUN = Math.max(1, Number(process.env.SPLM_AUTO_COLLECT_MAX || 5000));

let _busy = false;
let _timer = null;
let _lastRun = null;

function cleanName(value) {
  return String(value || '').replace(/\s+/g, '').toLowerCase();
}

function findCategory(cats, names, knownIds) {
  const wanted = names.map(cleanName);
  return cats.find((c) => wanted.includes(cleanName(c.name)))
    || cats.find((c) => knownIds.includes(c.id))
    || null;
}

export function resolveCollectionCategories({ create = false } = {}) {
  let cats = listCategories();
  let ip = findCategory(cats, IP_CATEGORY_NAMES, IP_CATEGORY_KNOWN_IDS);
  let domain = findCategory(cats, DOMAIN_CATEGORY_NAMES, DOMAIN_CATEGORY_KNOWN_IDS);
  const cn = cats.find((c) => c.id === 'cn') || cats.find((c) => !c.parent_id && c.name === '国内服务') || null;
  if (create) {
    if (!ip) {
      ip = saveCategory({
        id: IP_CATEGORY_FALLBACK_ID, name: '未定义IP归集', icon: '🧩',
        description: '发现页未识别 IP 自动归集（默认跟随 OpenBox 策略「国内」、低优先级）',
        sort: 910, parent_id: cn ? cn.id : '',
      });
    }
    if (!domain) {
      domain = saveCategory({
        id: DOMAIN_CATEGORY_FALLBACK_ID, name: '未定义域名归集', icon: '🌐',
        description: '发现页未识别域名自动归集（默认跟随 OpenBox 策略「国内」、低优先级）',
        sort: 920, parent_id: cn ? cn.id : '',
      });
    }
    cats = listCategories();
    ip = ip ? (cats.find((c) => c.id === ip.id) || ip) : null;
    domain = domain ? (cats.find((c) => c.id === domain.id) || domain) : null;
  }
  return { ip, domain };
}

export function isIpHost(host) {
  return net.isIP(host) !== 0;
}

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .replace(/\.$/, '');
}

function ipv4Int(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function in4(value, cidr) {
  const [base, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const b = ipv4Int(base);
  if (b == null || !Number.isInteger(bits)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (b & mask);
}

function ipv6BigInt(ip) {
  let s = String(ip || '').toLowerCase();
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':');
    const v4 = s.slice(idx + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    s = s.slice(0, idx + 1) + (((v4[0] << 8) | v4[1]) >>> 0).toString(16) + ':'
      + (((v4[2] << 8) | v4[3]) >>> 0).toString(16);
  }
  const halves = s.split('::');
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  } else {
    groups = s.split(':');
  }
  if (groups.length !== 8) return null;
  let v = 0n;
  for (let i = 0; i < 8; i++) {
    const part = parseInt(groups[i] || '0', 16);
    if (!Number.isFinite(part)) return null;
    v = (v << 16n) | BigInt(part);
  }
  return v;
}

function in6(value, cidr) {
  const [base, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const b = ipv6BigInt(base);
  if (b == null || !Number.isInteger(bits) || bits < 0 || bits > 128) return false;
  const shift = BigInt(128 - bits);
  return bits === 0 ? true : (value >> shift) === (b >> shift);
}

const V4_PRIVATE_RANGES = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
];
const V6_PRIVATE_RANGES = [
  '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '2001:db8::/32',
];

/** True for loopback / LAN / CGNAT / multicast / documentation / fake-IP. */
export function isPrivateOrReservedIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const value = ipv4Int(ip);
    return value == null || V4_PRIVATE_RANGES.some((r) => in4(value, r));
  }
  if (family === 6) {
    const value = ipv6BigInt(ip);
    if (value == null) return true;
    if (V6_PRIVATE_RANGES.some((r) => in6(value, r))) return true;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    if (in6(value, '::ffff:0:0/96')) {
      const lo = Number(value & 0xffffffffn) >>> 0;
      const v4 = `${(lo >>> 24) & 255}.${(lo >>> 16) & 255}.${(lo >>> 8) & 255}.${lo & 255}`;
      return isPrivateOrReservedIp(v4);
    }
    return false;
  }
  return true;
}

function normalizeDomain(value) {
  let s = normalizeHost(value);
  if (!s) return '';
  if (s.includes('://')) {
    try { s = new URL(s).hostname; } catch { return ''; }
  } else if (s.includes('/')) {
    try { s = new URL('http://' + s).hostname; } catch { return ''; }
  }
  s = s.replace(/^\*\./, '').replace(/\.$/, '');
  if (!s || s.length > 253 || net.isIP(s)) return '';
  if (s === 'localhost' || !s.includes('.')) return '';
  if (/\.(local|lan|localdomain|internal|arpa)$/i.test(s)) return '';
  const ascii = domainToASCII(s);
  if (!ascii) return '';
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(ascii)) return '';
  return ascii;
}

/** Normalize one observed host to the rule that should be written. */
export function collectionRuleForHost(rawHost) {
  const host = normalizeHost(rawHost);
  if (!host) return { host: '', type: '', value: '', reason: 'empty' };
  const family = net.isIP(host);
  if (family) {
    if (isPrivateOrReservedIp(host)) return { host, type: '', value: '', reason: 'private-ip' };
    return {
      host, type: 'ip', family,
      rule: { type: 'ipCidr', value: `${host}/${family === 6 ? 128 : 32}` },
    };
  }
  const domain = normalizeDomain(host);
  if (!domain) return { host, type: '', value: '', reason: 'invalid-domain' };
  return { host: domain, type: 'domain', rule: { type: 'domain', value: domain } };
}

function currentRuleKeys() {
  const keys = new Map();
  for (const it of listItems()) {
    for (const r of it.rules || []) {
      const type = String(r.type || '');
      const value = String(r.value || '').trim().toLowerCase();
      if (!value) continue;
      if (!keys.has(type + '|' + value)) keys.set(type + '|' + value, it);
    }
  }
  return keys;
}

function statusSnapshot() {
  const { ip, domain } = resolveCollectionCategories({ create: false });
  const items = listItems();
  const count = (id) => (id ? items.filter((it) => it.category_id === id).length : 0);
  return {
    enabled: getSetting(ENABLED_KEY, '1') !== '0',
    intervalMs: INTERVAL_MS,
    busy: _busy,
    lastRunAt: getSetting('auto_collect_last_run', ''),
    lastAddedIp: Number(getSetting('auto_collect_last_added_ip', '0')) || 0,
    lastAddedDomain: Number(getSetting('auto_collect_last_added_domain', '0')) || 0,
    lastSkipped: Number(getSetting('auto_collect_last_skipped', '0')) || 0,
    lastError: getSetting('auto_collect_last_error', ''),
    lastReason: getSetting('auto_collect_last_reason', ''),
    priority: AUTO_COLLECT_PRIORITY,
    categories: {
      ip: ip ? { id: ip.id, name: ip.name, count: count(ip.id) } : null,
      domain: domain ? { id: domain.id, name: domain.name, count: count(domain.id) } : null,
    },
    running: _lastRun,
  };
}

export function getAutoCollectStatus() {
  return statusSnapshot();
}

export function setAutoCollectEnabled(enabled) {
  setSetting(ENABLED_KEY, enabled ? '1' : '0');
  audit('auto-collect-toggle', enabled ? 'enabled' : 'disabled');
  return statusSnapshot();
}

function rememberRun(result) {
  _lastRun = {
    at: new Date().toISOString(),
    reason: result.reason || '',
    addedIp: result.addedIp || 0,
    addedDomain: result.addedDomain || 0,
    skipped: result.skipped || 0,
    error: result.error || '',
  };
  setSetting('auto_collect_last_run', _lastRun.at);
  setSetting('auto_collect_last_reason', _lastRun.reason);
  setSetting('auto_collect_last_added_ip', String(_lastRun.addedIp));
  setSetting('auto_collect_last_added_domain', String(_lastRun.addedDomain));
  setSetting('auto_collect_last_skipped', String(_lastRun.skipped));
  setSetting('auto_collect_last_error', _lastRun.error);
}

/**
 * Add the given observed unknown hosts to the two collection groups.
 * No-op for hosts already matched by any rule, private/reserved addresses,
 * local names or entries that already exist.
 */
export async function collectUnknownHosts(unknownHosts, { reason = 'discovery' } = {}) {
  if (_busy) return { skipped: 1, reason: 'busy', addedIp: 0, addedDomain: 0 };
  _busy = true;
  const result = {
    reason, addedIp: 0, addedDomain: 0, skipped: 0, errors: [],
    ip: [], domain: [],
  };
  let categories = { ip: null, domain: null };
  try {
    const hosts = Array.isArray(unknownHosts) ? unknownHosts : [];
    if (!hosts.length) {
      if (reason !== 'discovery-page') rememberRun(result);
      return result;
    }
    categories = resolveCollectionCategories({ create: true });
    if (!categories.ip || !categories.domain) {
      throw new Error('未找到或创建「未定义IP归集 / 未定义域名归集」分组');
    }
    const idx = await getIndex();
    const existingRules = currentRuleKeys();
    const seen = new Set();
    const stamp = new Date().toISOString();
    let added = 0;
    for (const raw of hosts) {
      if (added >= MAX_ADD_PER_RUN) { result.skipped++; continue; }
      const info = collectionRuleForHost(typeof raw === 'string' ? raw : raw?.host);
      if (!info.host || !info.rule) { result.skipped++; continue; }
      if (seen.has(info.host)) { result.skipped++; continue; }
      seen.add(info.host);
      // Re-check against the live index: another explicit group / domain / IP
      // or custom policy may have claimed it since discovery was rendered.
      const match = matchHost(info.host, idx);
      if (match?.matched) { result.skipped++; continue; }
      const ruleKey = info.rule.type + '|' + String(info.rule.value).toLowerCase();
      if (existingRules.has(ruleKey)) { result.skipped++; continue; }
      const categoryId = info.type === 'ip' ? categories.ip.id : categories.domain.id;
      const targetName = info.type === 'ip' ? '未定义IP归集' : '未定义域名归集';
      try {
        saveItem({
          category_id: categoryId,
          name: info.host,
          kind: AUTO_COLLECT_KIND,
          icon: info.type === 'ip' ? '🧩' : '🌐',
          description: `发现页未识别${info.type === 'ip' ? ' IP' : '域名'}自动归集到「${targetName}」；默认跟随 OpenBox 策略组「国内」（该组当前默认直连），低优先级，其他分组/设备策略/自定义策略优先。归集时间 ${stamp}。`,
          priority: AUTO_COLLECT_PRIORITY,
          enabled: 1,
          favorite: 0,
          force_global: 0,
          target_mode: 'policy',
          target_value: '国内',
          rules: [info.rule],
        });
        existingRules.set(ruleKey, { auto: true });
        added++;
        if (info.type === 'ip') { result.addedIp++; result.ip.push(info.host); }
        else { result.addedDomain++; result.domain.push(info.host); }
      } catch (e) {
        result.errors.push(`${info.host}: ${e.message}`);
      }
    }
    if (added) {
      invalidateIndex();
      audit('auto-collect', `ip +${result.addedIp} domain +${result.addedDomain} skipped ${result.skipped} reason=${reason}`);
    }
    if (result.errors.length) result.error = result.errors.slice(0, 5).join('; ');
    rememberRun(result);
    return result;
  } catch (e) {
    result.error = e.message || String(e);
    rememberRun(result);
    audit('auto-collect-error', result.error.slice(0, 500));
    return result;
  } finally {
    _busy = false;
  }
}

/** Refresh traffic stats and collect whatever is still unknown (168h window). */
export async function runAutoCollect({ reason = 'manual', force = false } = {}) {
  if (!force && getSetting(ENABLED_KEY, '1') === '0') {
    return { skipped: 1, disabled: true, reason, addedIp: 0, addedDomain: 0 };
  }
  if (_busy) return { skipped: 1, busy: true, reason, addedIp: 0, addedDomain: 0 };
  let d;
  try {
    d = await getDiscovery({ hours: 168 });
  } catch (e) {
    rememberRun({ reason, addedIp: 0, addedDomain: 0, skipped: 0, error: e.message });
    return { reason, addedIp: 0, addedDomain: 0, skipped: 0, error: e.message };
  }
  return collectUnknownHosts(d.unknownHosts || [], { reason });
}

/** Best-effort background collection after a discovery response. */
export function scheduleCollectFromDiscovery(unknownHosts) {
  if (getSetting(ENABLED_KEY, '1') === '0' || _busy) return;
  if (!Array.isArray(unknownHosts) || !unknownHosts.length) return;
  setImmediate(() => { collectUnknownHosts(unknownHosts, { reason: 'discovery-page' }).catch(() => {}); });
}

export function startAutoCollector() {
  if (_timer) return;
  _timer = setInterval(() => {
    runAutoCollect({ reason: 'timer' }).catch(() => {});
  }, INTERVAL_MS);
  if (typeof _timer.unref === 'function') _timer.unref();
  // Catch up shortly after boot without slowing down service startup.
  const first = setTimeout(() => {
    runAutoCollect({ reason: 'startup' }).catch(() => {});
  }, Math.min(60 * 1000, INTERVAL_MS));
  if (typeof first.unref === 'function') first.unref();
}
