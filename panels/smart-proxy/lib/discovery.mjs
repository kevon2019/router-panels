import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { DatabaseSync } from 'node:sqlite';
import {
  db, listItems, listCategories, getSetting, setSetting, listDevicePolicies, listDeviceItemPolicies, listDeviceLabels,
  listDeviceGroupPolicies,
} from './db.mjs';
import { openbox } from './openbox.mjs';

const OPENBOX_DB = process.env.OPENBOX_DB || '/opt/open-box/data/openbox.sqlite';
const TZ = process.env.SPLM_TZ || 'Asia/Shanghai';
const DNS_LOG = process.env.SPLM_DNS_LOG || '/tmp/privacy-panel-dns.log';
const DNS_SERVER = process.env.SPLM_DNS_SERVER || '127.0.0.1';
const RESET_SETTING = 'discovery_reset_at';
const MAX_HOSTS_PER_DEVICE = 50;
const WEEK_MAX_HOSTS_PER_DEVICE = 500;
const DNS_LOG_MAX_BYTES = 8 * 1024 * 1024;
const INDEX_TTL_MS = 12 * 3600 * 1000;
const MAX_POLICY_ENTRIES = 3000;
// Bump when the serialized index shape changes so a stale index_cache is
// rebuilt instead of being reused with missing rule data.
const INDEX_VERSION = 3;

function priorityOf(value) {
  if (value === null || value === undefined || value === '') return 100;
  const n = Number(value);
  return Number.isFinite(n) ? n : 100;
}

// Must match overlay.mjs.  The discovery index should identify the rule that
// will actually win, not merely the most specific rule from a lower tier.
function itemTier(it) {
  if (it.force_global === 1 || it.force_global === true || it.force_global === '1') return 0;
  const kind = String(it.kind || '');
  if (kind === 'auto-collect') return 3;
  if (kind === 'ranking') return 2;
  return 1;
}

function sha(v) {
  return crypto.createHash('sha1').update(String(v)).digest('hex');
}

function hourKeyOfDate(d) {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hour12: false,
  }).format(d);
  const m = fmt.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2})/);
  return m ? `${m[1]}@${m[2]}` : fmt;
}

function nowHourKey(offsetHours = 0) {
  return hourKeyOfDate(new Date(Date.now() + offsetHours * 3600 * 1000));
}

// The traffic tables are hourly buckets.  A panel-local "clear" therefore
// takes effect from the next full hour: everything before that hour is
// ignored for this panel, while OpenBox's own statistics stay untouched.
function startOfNextHour(ms) {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime() + 3600 * 1000;
}

function resetState() {
  const resetAt = Number(getSetting(RESET_SETTING, 0)) || 0;
  return {
    resetAt,
    resetHour: resetAt ? hourKeyOfDate(new Date(resetAt)) : '',
    clearedAt: resetAt ? new Date(resetAt).toISOString() : null,
    resumeAt: resetAt ? new Date(startOfNextHour(resetAt)).toISOString() : null,
  };
}

export function discoveryResetState() {
  return resetState();
}

function isIp(host) {
  return net.isIP(host) !== 0;
}

function isLoopbackIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  return s === '::1' || s === '0:0:0:0:0:0:0:1' || s === '127.0.0.1' || s.startsWith('127.');
}

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .replace(/\.$/, '');
}

function ipv4ToBigInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc << 8n) + BigInt(Number(part) || 0), 0n);
}

function ipv6ToBigInt(ip) {
  let s = String(ip || '').toLowerCase();
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':');
    const v4 = s.slice(idx + 1).split('.').map(Number);
    const hi = ((v4[0] || 0) << 8) | (v4[1] || 0);
    const lo = ((v4[2] || 0) << 8) | (v4[3] || 0);
    s = s.slice(0, idx + 1) + hi.toString(16) + ':' + lo.toString(16);
  }
  const halves = s.split('::');
  let groups = [];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const zeros = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array(zeros).fill('0'), ...right];
  } else {
    groups = s.split(':');
  }
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 16n) | BigInt(parseInt(groups[i] || '0', 16) || 0);
  return value;
}

function ipToBigInt(ip) {
  const family = net.isIP(ip);
  if (family === 4) return ipv4ToBigInt(ip);
  if (family === 6) return ipv6ToBigInt(ip);
  return null;
}

function maskForBits(family, bits) {
  const total = family === 4 ? 32 : 128;
  if (bits <= 0) return 0n;
  if (bits >= total) return (1n << BigInt(total)) - 1n;
  return ((1n << BigInt(bits)) - 1n) << BigInt(total - bits);
}

function normalizeCidr(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return null;
  const slash = text.indexOf('/');
  let ip = slash >= 0 ? text.slice(0, slash) : text;
  const bitsText = slash >= 0 ? text.slice(slash + 1).trim() : '';
  ip = ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '');
  const family = net.isIP(ip);
  if (!family) return null;
  const total = family === 4 ? 32 : 128;
  let bits;
  if (!bitsText) bits = total;
  else {
    if (!/^\d+$/.test(bitsText)) return null;
    bits = Number(bitsText);
  }
  if (!Number.isInteger(bits) || bits < 0 || bits > total) return null;
  const base = ipToBigInt(ip);
  if (base === null) return null;
  return { family, bits, base: base & maskForBits(family, bits) };
}

const HOUR_FMT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

// traffic_daily stores an hour key such as 2026-12-26@12 in the configured
// timezone.  Turn it into a real instant so the browser can show it with
// the same formatter as connection start/last-seen timestamps.
function hourKeyToIso(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})@(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return null;
  const target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), 0, 0);
  let ts = target;
  for (let i = 0; i < 2; i++) {
    const p = {};
    for (const part of HOUR_FMT.formatToParts(new Date(ts))) {
      if (part.type !== 'literal') p[part.type] = part.value;
    }
    const shown = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
      Number(p.hour), Number(p.minute), Number(p.second));
    ts += target - shown;
  }
  return new Date(ts).toISOString();
}

function parseTimeMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function toIsoOr(value, fallback) {
  const ms = parseTimeMs(value);
  return ms ? new Date(ms).toISOString() : fallback;
}

const SECOND_LEVEL = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.hk', 'net.hk', 'org.hk', 'edu.hk', 'gov.hk',
  'com.tw', 'net.tw', 'org.tw', 'edu.tw', 'gov.tw',
  'com.mo', 'com.uk', 'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'com.br', 'net.br', 'org.br', 'com.sg', 'com.my', 'co.id', 'com.ph', 'co.th',
  'com.vn', 'com.tr', 'co.kr', 'or.kr', 'com.mx', 'com.ar', 'com.ru', 'com.ua',
  'com.pl', 'com.es', 'com.it', 'co.in', 'co.za', 'co.nz', 'co.il',
]);

export function registrableDomain(host) {
  const h = normalizeHost(host);
  if (!h || isIp(h)) return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const last2 = parts.slice(-2).join('.');
  if (SECOND_LEVEL.has(last2)) return parts.slice(-3).join('.');
  return last2;
}

export function hostSuffixes(host) {
  const h = normalizeHost(host);
  const parts = h.split('.');
  const out = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(i).join('.'));
  return out;
}

async function fetchRuleSet(tag, { maxEntries = 30000 } = {}) {
  const first = await openbox.getRuleSetEntries(tag, { limit: 1, offset: 0 });
  const total = Number(first.total ?? first.matched ?? 0);
  const entries = [];
  let offset = 0;
  let truncated = false;
  while (offset < total) {
    const r = await openbox.getRuleSetEntries(tag, { limit: 500, offset });
    const batch = r.entries || [];
    if (!batch.length) break;
    entries.push(...batch);
    offset += batch.length;
    if (entries.length >= maxEntries) { truncated = true; break; }
  }
  return { entries, total, truncated };
}

function addIpCidr(map, value, owner) {
  const cidr = normalizeCidr(value);
  if (!cidr) return;
  const groups = cidr.family === 4 ? map.ip4 : map.ip6;
  if (!groups) return;
  let byBase = groups.get(cidr.bits);
  if (!byBase) { byBase = new Map(); groups.set(cidr.bits, byBase); }
  if (!byBase.has(cidr.base)) byBase.set(cidr.base, owner);
}

function addEntryByType(map, type, value, owner) {
  if (type === 'ip_cidr' || type === 'ipCidr') {
    addIpCidr(map, value, owner);
    return;
  }
  const v = normalizeHost(value);
  if (!v) return;
  if (type === 'domain_suffix' || type === 'domainSuffix') {
    if (!map.suffix.has(v)) map.suffix.set(v, owner);
  } else if (type === 'domain_keyword' || type === 'domainKeyword' || type === 'keyword') {
    if (!map.keyword.has(v)) map.keyword.set(v, owner);
  } else if (type === 'domain' || type === 'domain_exact') {
    if (!map.exact.has(v)) map.exact.set(v, owner);
  }
}

function itemFingerprint(items) {
  return sha(JSON.stringify(items.map((it) => ({
    id: it.id, name: it.name, category_id: it.category_id, priority: it.priority,
    kind: it.kind, force_global: it.force_global, enabled: it.enabled,
    rules: (it.rules || []).map((r) => [r.type, r.value]),
  })).sort((a, b) => String(a.id).localeCompare(String(b.id)))));
}

function policyFingerprint(profile) {
  return sha(JSON.stringify((profile.routing?.policies || []).map((p) => ({
    name: p.name, rulesets: p.rulesets || [], domain: p.domain || [], domainSuffix: p.domainSuffix || [],
    domainKeyword: p.domainKeyword || [], ipCidr: p.ipCidr || [],
  }))));
}

function serializeIpGroups(ip4, ip6) {
  const out = [];
  for (const [family, groups] of [[4, ip4], [6, ip6]]) {
    if (!groups) continue;
    for (const [bits, byBase] of groups) {
      for (const [base, owner] of byBase) out.push([family, Number(bits), base.toString(16), owner]);
    }
  }
  return out;
}

function deserializeIpGroups(list) {
  const ip4 = new Map();
  const ip6 = new Map();
  for (const row of Array.isArray(list) ? list : []) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const family = Number(row[0]);
    const bits = Number(row[1]);
    if ((family !== 4 && family !== 6) || !Number.isInteger(bits)) continue;
    if (bits < 0 || bits > (family === 4 ? 32 : 128)) continue;
    let base;
    try { base = BigInt('0x' + String(row[2] || '0')); } catch { continue; }
    const groups = family === 4 ? ip4 : ip6;
    let byBase = groups.get(bits);
    if (!byBase) { byBase = new Map(); groups.set(bits, byBase); }
    if (!byBase.has(base)) byBase.set(base, row[3]);
  }
  return { ip4, ip6 };
}

function serializeIndex(idx) {
  return {
    v: INDEX_VERSION,
    at: idx.at,
    fingerprint: idx.fingerprint,
    warnings: idx.warnings,
    items: {
      meta: idx.items.meta,
      exact: [...idx.items.exact.entries()],
      suffix: [...idx.items.suffix.entries()],
      keyword: [...idx.items.keyword.entries()],
      ipCidr: serializeIpGroups(idx.items.ip4, idx.items.ip6),
    },
    policies: idx.policies.map((p) => ({
      name: p.name,
      exact: [...p.exact],
      suffix: [...p.suffix],
      keyword: [...p.keyword],
      ipCidr: serializeIpGroups(p.ip4, p.ip6),
    })),
  };
}

function deserializeIndex(raw) {
  if (!raw) return null;
  const exact = new Map(raw.items?.exact || []);
  const suffix = new Map(raw.items?.suffix || []);
  const keyword = new Map(raw.items?.keyword || []);
  const itemIp = deserializeIpGroups(raw.items?.ipCidr);
  return {
    at: raw.at,
    fingerprint: raw.fingerprint,
    warnings: raw.warnings || [],
    items: {
      meta: raw.items?.meta || {}, exact, suffix, keyword,
      ip4: itemIp.ip4, ip6: itemIp.ip6,
    },
    policies: (raw.policies || []).map((p) => {
      const ip = deserializeIpGroups(p.ipCidr);
      return {
        name: p.name,
        exact: new Set(p.exact || []),
        suffix: new Set(p.suffix || []),
        keyword: new Set(p.keyword || []),
        ip4: ip.ip4, ip6: ip.ip6,
      };
    }),
  };
}

let _index = null;
let _indexPromise = null;

export async function getIndex({ force = false } = {}) {
  const items = listItems();
  const categories = listCategories();
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const itemFp = itemFingerprint(items);
  let profile = null;
  let policyFp = '';
  try {
    profile = await openbox.getProfile();
    policyFp = policyFingerprint(profile);
  } catch {
    profile = null;
  }
  const fingerprint = itemFp + ':' + policyFp;
  if (!force && _index && _index.fingerprint === fingerprint && Date.now() - _index.at < INDEX_TTL_MS) return _index;
  if (!force && !_index) {
    try {
      const cached = JSON.parse(getSetting('index_cache', 'null'));
      if (cached && cached.v === INDEX_VERSION && cached.fingerprint === fingerprint && Date.now() - cached.at < INDEX_TTL_MS) {
        _index = deserializeIndex(cached);
        return _index;
      }
    } catch {}
  }
  if (_indexPromise) return _indexPromise;
  _indexPromise = (async () => {
    const warnings = [];
    const itemIdx = {
      meta: {}, exact: new Map(), suffix: new Map(), keyword: new Map(),
      ip4: new Map(), ip6: new Map(),
    };
    // Build the index in effective precedence order and include both geosite
    // and geoip rule sets.  Adding explicit rules and expanded rule-set entries
    // in the same item order means the first owner of a key is the same item
    // that wins in the compiled route rules.  Disabled items do not participate.
    const enabledItems = items
      .filter((it) => it.enabled !== 0 && it.enabled !== false)
      .sort((a, b) => {
        const tierDiff = itemTier(a) - itemTier(b);
        if (tierDiff) return tierDiff;
        return priorityOf(a.priority) - priorityOf(b.priority)
          || String(a.name).localeCompare(String(b.name));
      });
    const tagKeys = [];
    const tagSet = new Set();
    for (const it of enabledItems) {
      for (const r of it.rules || []) {
        if (r.type !== 'geosite' && r.type !== 'geoip') continue;
        const raw = String(r.value || '').replace(new RegExp('^' + r.type + '-'), '');
        const tag = r.type + '-' + raw;
        if (tagSet.has(tag)) continue;
        tagSet.add(tag);
        tagKeys.push(tag);
      }
    }
    const tagEntries = new Map();
    for (const tag of tagKeys) {
      try {
        const { entries, total, truncated } = await fetchRuleSet(tag, { maxEntries: 30000 });
        if (truncated) warnings.push(`规则集 ${tag} 过大，已截断（${total} 条）`);
        tagEntries.set(tag, entries.map((e) => ({
          type: String(e.type || ''), value: String(e.value ?? e.content ?? ''),
        })));
      } catch (e) {
        warnings.push(`读取规则集 ${tag} 失败: ${e.message}`);
        tagEntries.set(tag, []);
      }
    }
    for (const it of enabledItems) {
      itemIdx.meta[it.id] = {
        id: it.id, name: it.name, priority: priorityOf(it.priority), tier: itemTier(it),
        categoryId: it.category_id || '', categoryName: catName.get(it.category_id) || '',
        enabled: true,
      };
      for (const r of it.rules || []) {
        if (r.type === 'geosite' || r.type === 'geoip') {
          const raw = String(r.value || '').replace(new RegExp('^' + r.type + '-'), '');
          for (const e of tagEntries.get(r.type + '-' + raw) || []) {
            addEntryByType(itemIdx, e.type, e.value, it.id);
          }
        } else {
          addEntryByType(itemIdx, r.type, r.value, it.id);
        }
      }
    }
    const policies = [];
    if (profile) {
      for (const p of profile.routing?.policies || []) {
        if (['国内', '国外'].includes(p.name)) continue;
        const exact = new Set();
        const suffix = new Set();
        const keyword = new Set();
        const ip4 = new Map();
        const ip6 = new Map();
        const ipGroups = { ip4, ip6 };
        for (const d of p.domain || []) exact.add(normalizeHost(d));
        for (const d of p.domainSuffix || []) suffix.add(normalizeHost(d));
        for (const d of p.domainKeyword || []) keyword.add(String(d).toLowerCase());
        for (const c of p.ipCidr || []) addIpCidr(ipGroups, c, p.name);
        for (const tag of p.rulesets || []) {
          if (!tag.startsWith('geosite-')) continue;
          try {
            const first = await openbox.getRuleSetEntries(tag, { limit: 1, offset: 0 });
            const total = Number(first.total ?? first.matched ?? 0);
            if (total > MAX_POLICY_ENTRIES) {
              warnings.push(`现有分流「${p.name}」规则集 ${tag} 过大（${total}），未用于识别`);
              continue;
            }
            let offset = 0;
            while (offset < total) {
              const r = await openbox.getRuleSetEntries(tag, { limit: 500, offset });
              const batch = r.entries || [];
              if (!batch.length) break;
              for (const e of batch) {
                const t = String(e.type || '');
                const v = String(e.value ?? e.content ?? '');
                if (t === 'domain_suffix' || t === 'domainSuffix') suffix.add(normalizeHost(v));
                else if (t === 'domain_keyword' || t === 'domainKeyword') keyword.add(String(v).toLowerCase());
                else if (t === 'domain' || t === 'domain_exact') suffix.add(normalizeHost(v));
                else if (t === 'ip_cidr' || t === 'ipCidr') addIpCidr(ipGroups, v, p.name);
              }
              offset += batch.length;
            }
          } catch (e) {
            warnings.push(`读取现有分流「${p.name}」规则集 ${tag} 失败: ${e.message}`);
          }
        }
        if (exact.size || suffix.size || keyword.size || ip4.size || ip6.size) {
          policies.push({ name: p.name, exact, suffix, keyword, ip4, ip6 });
        }
      }
    }
    const at = Date.now();
    const idx = { at, fingerprint, warnings, items: itemIdx, policies };
    _index = idx;
    try { setSetting('index_cache', JSON.stringify(serializeIndex(idx))); } catch (e) { console.warn('index cache write failed', e.message); }
    return idx;
  })().finally(() => { _indexPromise = null; });
  return _indexPromise;
}

function confidenceFrom(specificity) {
  if (specificity >= 100000) return 'exact';
  if (specificity >= 1000) return 'suffix';
  return 'keyword';
}

function ipGroupMatches(groups, family, value) {
  if (!groups) return -1;
  let best = -1;
  for (const [bits, byBase] of groups) {
    const mask = maskForBits(family, bits);
    if (byBase.has(value & mask)) best = Math.max(best, bits);
  }
  return best;
}

function matchIpHost(h, idx) {
  const family = net.isIP(h);
  const value = ipToBigInt(h);
  if (!family || value === null) return { matched: false, source: null, specificity: 0 };
  const itemGroups = family === 4 ? idx.items?.ip4 : idx.items?.ip6;
  let best = null;
  if (itemGroups) {
    const better = (meta, owner, specificity) => {
      if (!best) return true;
      if (meta.tier !== best.tier) return meta.tier < best.tier;
      if (meta.priority !== best.priority) return meta.priority < best.priority;
      if (specificity !== best.specificity) return specificity > best.specificity;
      return String(owner) < String(best.itemId);
    };
    for (const [bits, byBase] of itemGroups) {
      const owner = byBase.get(value & maskForBits(family, bits));
      if (!owner) continue;
      const meta = idx.items.meta[owner];
      if (!meta) continue;
      const specificity = 100000 + bits;
      if (better(meta, owner, specificity)) {
        best = { itemId: owner, specificity, priority: meta.priority, tier: meta.tier };
      }
    }
  }
  if (best) {
    const meta = idx.items.meta[best.itemId];
    return {
      matched: true, source: 'item', itemId: meta.id, itemName: meta.name,
      categoryId: meta.categoryId, categoryName: meta.categoryName, enabled: meta.enabled,
      specificity: best.specificity, confidence: 'exact', how: 'cidr',
    };
  }
  for (const p of idx.policies || []) {
    const bits = ipGroupMatches(family === 4 ? p.ip4 : p.ip6, family, value);
    if (bits >= 0) {
      return {
        matched: true, source: 'policy', policy: p.name,
        specificity: 100000 + bits, confidence: 'exact', how: 'cidr',
      };
    }
  }
  return { matched: false, source: null, specificity: 0 };
}

export function matchHost(host, idx) {
  const h = normalizeHost(host);
  if (!h) {
    return { matched: false, source: null, specificity: 0 };
  }
  if (isIp(h)) return matchIpHost(h, idx);
  const suffixes = hostSuffixes(h);
  let best = null;
  const consider = (owner, spec, how) => {
    const meta = idx.items.meta[owner];
    if (!meta) return;
    const better = !best
      || meta.tier < best.tier
      || (meta.tier === best.tier && meta.priority < best.priority)
      || (meta.tier === best.tier && meta.priority === best.priority && spec > best.specificity)
      || (meta.tier === best.tier && meta.priority === best.priority && spec === best.specificity
        && String(owner) < String(best.itemId));
    if (!better) return;
    best = { itemId: owner, specificity: spec, how, priority: meta.priority, tier: meta.tier };
  };
  const exact = idx.items.exact.get(h);
  if (exact) consider(exact, 100000 + h.length, 'exact');
  for (const s of suffixes) {
    const owner = idx.items.suffix.get(s);
    if (owner) consider(owner, 1000 + s.length, 'suffix');
  }
  for (const [kw, owner] of idx.items.keyword) {
    if (kw && h.includes(kw)) consider(owner, kw.length, 'keyword');
  }
  if (best) {
    const meta = idx.items.meta[best.itemId];
    return {
      matched: true, source: 'item', itemId: meta.id, itemName: meta.name,
      categoryId: meta.categoryId, categoryName: meta.categoryName, enabled: meta.enabled,
      specificity: best.specificity, confidence: confidenceFrom(best.specificity), how: best.how,
    };
  }
  for (const p of idx.policies) {
    if (p.exact.has(h)) return { matched: true, source: 'policy', policy: p.name, specificity: 100000 };
    if (suffixes.some((s) => p.suffix.has(s))) return { matched: true, source: 'policy', policy: p.name, specificity: 1000 };
    for (const kw of p.keyword) if (kw && h.includes(kw)) return { matched: true, source: 'policy', policy: p.name, specificity: kw.length };
  }
  return { matched: false, source: null, specificity: 0 };
}

function readDhcpLeases() {
  const out = { byIp: new Map(), byMac: new Map() };
  try {
    const text = fs.readFileSync('/tmp/dhcp.leases', 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const p = line.trim().split(/\s+/);
      if (p.length < 4) continue;
      const [expiry, mac, ip, host] = p;
      if (!mac || !ip) continue;
      const m = mac.toLowerCase();
      const name = host && host !== '*' ? host : '';
      const rec = { ip, mac: m, name };
      if (!out.byIp.has(ip)) out.byIp.set(ip, rec);
      if (!out.byMac.has(m)) out.byMac.set(m, rec);
    }
  } catch {}
  try {
    const text = fs.readFileSync('/proc/net/arp', 'utf8');
    for (const line of text.split(/\r?\n/).slice(1)) {
      const p = line.trim().split(/\s+/);
      if (p.length < 4) continue;
      const [ip, , flags, mac] = p;
      if (!mac || mac === '00:00:00:00:00:00' || flags === '0x0') continue;
      x: {
        const m = mac.toLowerCase();
        if (!out.byIp.has(ip)) out.byIp.set(ip, { ip, mac: m, name: '' });
        if (!out.byMac.has(m)) out.byMac.set(m, { ip, mac: m, name: '' });
      }
    }
  } catch {}
  return out;
}

function readIpv6Neighbors() {
  const out = new Map();
  let text = '';
  for (const bin of ['/usr/sbin/ip', '/sbin/ip', 'ip']) {
    try {
      text = execFileSync(bin, ['-6', 'neigh', 'show'], { encoding: 'utf8', timeout: 3000 });
      break;
    } catch {}
  }
  if (!text) return out;
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+)\s+dev\s+(\S+)\s+lladdr\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})\s+\S+/i.exec(line.trim());
    if (!m) continue;
    const [, rawAddr, dev, rawMac] = m;
    // Only LAN-side neighbors belong to the device list.  WAN/PPP/tunnel
    // neighbors are the router's peers, not LAN clients.
    if (!/^(br-lan|lan\d*)$/i.test(dev)) continue;
    const addr = rawAddr.toLowerCase().replace(/%.*$/, '');
    if (!addr || addr.startsWith('ff')) continue;
    const scope = addr.startsWith('fe80:')
      ? 'link-local'
      : (addr.startsWith('fc') || addr.startsWith('fd') ? 'ula' : 'global');
    const mac = rawMac.toLowerCase();
    if (!out.has(mac)) out.set(mac, new Map());
    out.get(mac).set(addr, scope);
  }
  return out;
}

// Most LAN clients keep the standard EUI-64 link-local address even when the
// router has RA/DHCPv6 disabled.  It is only shown as a fallback (and marked
// as derived) when the neighbour table has no real IPv6 entry for the MAC.
function deriveLinkLocal(mac) {
  const parts = String(mac || '').toLowerCase().split(':').map((x) => parseInt(x, 16));
  if (parts.length !== 6 || parts.some((n) => Number.isNaN(n))) return '';
  parts[0] ^= 0x02;
  const bytes = [parts[0], parts[1], parts[2], 0xff, 0xfe, parts[3], parts[4], parts[5]];
  const hex = bytes.map((n) => n.toString(16).padStart(2, '0')).join('');
  const groups = [hex.slice(0, 4), hex.slice(4, 8), hex.slice(8, 12), hex.slice(12, 16)]
    .map((g) => g.replace(/^0+/, '') || '0');
  return 'fe80::' + groups.join(':');
}

function ipv6ForMac(mac, neighbors) {
  const out = [];
  const seen = new Set();
  const fromNeigh = mac ? neighbors.get(mac) : null;
  if (fromNeigh) {
    for (const [addr, scope] of fromNeigh) {
      if (seen.has(addr)) continue;
      seen.add(addr);
      out.push({ addr, scope, derived: false });
    }
  }
  // Only use the EUI-64 fallback when the neighbour table has nothing at all
  // for this MAC.  If an observed address exists, do not invent a second one.
  const derived = deriveLinkLocal(mac);
  if (!out.length && derived) out.push({ addr: derived, scope: 'link-local', derived: true });
  const rank = { global: 0, ula: 1, 'link-local': 2 };
  out.sort((a, b) => (a.derived ? 1 : 0) - (b.derived ? 1 : 0)
    || (rank[a.scope] ?? 9) - (rank[b.scope] ?? 9)
    || a.addr.localeCompare(b.addr));
  return out;
}

function readOpenBoxTraffic(hours, resetHour = '') {
  const db = new DatabaseSync(OPENBOX_DB, { readOnly: true });
  try {
    const start = nowHourKey(-hours);
    const q = (kind) => {
      const rows = db.prepare(
        'SELECT day,key,up,down,conns FROM traffic_daily WHERE kind=? AND day>=? AND day LIKE \'%@%\''
      ).all(kind, start);
      return resetHour ? rows.filter((r) => String(r.day) > resetHour) : rows;
    };
    return { clientHost: q('client_host'), clientNode: q('client_node'), client: q('client') };
  } finally {
    try { db.close(); } catch {}
  }
}

const CONN_SAMPLE_MS = Math.max(2000, Number(process.env.SPLM_CONN_SAMPLE_MS || 5000));
let _connSample = { at: 0, lastError: '', lastCount: 0, intervalMs: CONN_SAMPLE_MS };
let _connSampling = false;
let _connTimer = null;

function parseJsonList(value) {
  try {
    const v = JSON.parse(String(value || '[]'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function liveDeviceResolver(clients, leases, labels) {
  const byIp = new Map();
  for (const c of clients || []) {
    if (!c?.ip) continue;
    byIp.set(c.ip, {
      ip: c.ip,
      mac: String(c.mac || '').toLowerCase(),
      name: c.name || c.host || '',
    });
  }
  for (const [ip, rec] of leases.byIp) {
    if (byIp.has(ip)) continue;
    byIp.set(ip, { ip, mac: rec.mac || '', name: rec.name || '' });
  }
  return (ip) => {
    const rec = byIp.get(ip) || {};
    const mac = String(rec.mac || '').toLowerCase();
    const key = mac ? 'mac:' + mac : (ip ? 'ip:' + ip : '');
    const name = labels.get(key) || (ip ? labels.get('ip:' + ip) : '') || rec.name || '';
    return { key, name, mac };
  };
}

// OpenBox's traffic_daily table is hourly.  To expose real connection start
// times and durations, the panel keeps its own lightweight 5-second sample of
// the kernel's live connection table.  Each OpenBox connection id is one row;
// when it disappears, closed_at is filled with the next sample time.
export async function sampleConnections() {
  if (_connSampling) return;
  _connSampling = true;
  const sampleAt = new Date().toISOString();
  try {
    const [connResp, clients] = await Promise.all([
      openbox.getControllerConnections(),
      openbox.getClients().catch(() => []),
    ]);
    const leases = readDhcpLeases();
    const labelRows = listDeviceLabels();
    const labels = new Map(labelRows.map((l) => [l.device_key, l.name]));
    const resolveDevice = liveDeviceResolver(clients, leases, labels);
    const active = connResp.connections || [];
    const database = db();
    const upsert = database.prepare(`
      INSERT INTO connection_sessions
        (conn_id,start_at,first_seen_at,last_seen_at,closed_at,device_key,device_name,
         source_ip,source_port,host,destination_ip,destination_port,fake_ip,network,
         inbound_type,chains_json,rule,upload,download,sample_at)
      VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(conn_id) DO UPDATE SET
        start_at=excluded.start_at, last_seen_at=excluded.last_seen_at, closed_at=NULL,
        device_key=excluded.device_key, device_name=excluded.device_name,
        source_ip=excluded.source_ip, source_port=excluded.source_port,
        host=excluded.host, destination_ip=excluded.destination_ip,
        destination_port=excluded.destination_port, fake_ip=excluded.fake_ip,
        network=excluded.network, inbound_type=excluded.inbound_type,
        chains_json=excluded.chains_json, rule=excluded.rule,
        upload=excluded.upload, download=excluded.download, sample_at=excluded.sample_at
    `);
    database.exec('BEGIN IMMEDIATE');
    try {
      // Mark every previously-active row closed first; re-upserts below reopen
      // the connections that are still present.  This avoids a huge NOT IN list.
      database.prepare('UPDATE connection_sessions SET closed_at=? WHERE closed_at IS NULL').run(sampleAt);
      for (const c of active) {
        const meta = c.metadata || {};
        const sourceIp = String(meta.sourceIP || '');
        const host = String(meta.host || meta.sniffHost || meta.destinationIP || meta.fakeIP || '');
        const dev = resolveDevice(sourceIp);
        upsert.run(
          String(c.id || ''),
          toIsoOr(c.start, sampleAt),
          sampleAt,
          sampleAt,
          dev.key,
          dev.name,
          sourceIp,
          String(meta.sourcePort || ''),
          host,
          String(meta.destinationIP || ''),
          String(meta.destinationPort || ''),
          String(meta.fakeIP || ''),
          String(meta.network || ''),
          String(meta.type || ''),
          JSON.stringify(Array.isArray(c.chains) ? c.chains : []),
          String(c.rule || ''),
          Number(c.upload) || 0,
          Number(c.download) || 0,
          sampleAt,
        );
      }
      // Keep the panel's sampled connection sessions for 30 days so the
      // per-device "最近访问" history can show all sessions for the month.
      const cutoff = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      database.prepare('DELETE FROM connection_sessions WHERE last_seen_at < ?').run(cutoff);
      database.exec('COMMIT');
    } catch (e) {
      try { database.exec('ROLLBACK'); } catch {}
      throw e;
    }
    _connSample = { at: Date.now(), lastError: '', lastCount: active.length, intervalMs: CONN_SAMPLE_MS };
  } catch (e) {
    _connSample = { ..._connSample, lastError: e.message || String(e), intervalMs: CONN_SAMPLE_MS };
  } finally {
    _connSampling = false;
  }
}

export function startConnectionSampler(ms = CONN_SAMPLE_MS) {
  const interval = Math.max(2000, Number(ms) || CONN_SAMPLE_MS);
  _connSample.intervalMs = interval;
  if (_connTimer) return;
  sampleConnections().catch(() => {});
  _connTimer = setInterval(() => { sampleConnections().catch(() => {}); }, interval);
  if (_connTimer.unref) _connTimer.unref();
}

export function getLiveConnectionState({ hours = 2, limit = 500, activeOnly = false } = {}) {
  const h = Math.max(1, Math.min(168, Number(hours) || 2));
  const lim = Math.max(1, Math.min(2000, Number(limit) || 500));
  const now = Date.now();
  const reset = resetState();
  const clearedFrom = reset.resetAt ? startOfNextHour(reset.resetAt) : 0;
  const windowStart = Math.max(now - h * 3600 * 1000, clearedFrom);
  const interval = _connSample.intervalMs || CONN_SAMPLE_MS;
  const activeCutoff = now - Math.max(3 * interval, 20000);
  const rows = activeOnly
    ? db().prepare(
      'SELECT * FROM connection_sessions WHERE closed_at IS NULL AND last_seen_at >= ? ORDER BY start_at DESC LIMIT ?'
    ).all(new Date(activeCutoff).toISOString(), lim)
    : db().prepare(
      'SELECT * FROM connection_sessions WHERE last_seen_at >= ? ORDER BY start_at DESC LIMIT ?'
    ).all(new Date(windowStart).toISOString(), lim);
  const mapped = rows.map((r) => {
    const startMs = parseTimeMs(r.start_at) || parseTimeMs(r.last_seen_at);
    const lastMs = parseTimeMs(r.last_seen_at);
    const closedMs = parseTimeMs(r.closed_at);
    const active = !r.closed_at && lastMs >= activeCutoff;
    const endMs = closedMs || now;
    return {
      id: r.conn_id,
      startAt: r.start_at,
      startMs,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      lastSeenMs: lastMs,
      closedAt: r.closed_at || null,
      active,
      durationMs: Math.max(0, endMs - startMs),
      deviceKey: r.device_key,
      deviceName: r.device_name,
      sourceIp: r.source_ip,
      sourcePort: r.source_port,
      host: r.host,
      destinationIp: r.destination_ip,
      destinationPort: r.destination_port,
      fakeIp: r.fake_ip,
      network: r.network,
      inboundType: r.inbound_type,
      chains: parseJsonList(r.chains_json),
      rule: r.rule,
      upload: Number(r.upload) || 0,
      download: Number(r.download) || 0,
      bytes: (Number(r.upload) || 0) + (Number(r.download) || 0),
    };
  });
  const connections = mapped.filter((r) => r.active);
  return {
    at: new Date(now).toISOString(),
    sampleAt: _connSample.at ? new Date(_connSample.at).toISOString() : null,
    intervalMs: interval,
    lastError: _connSample.lastError || '',
    activeCount: connections.length,
    totalInWindow: mapped.length,
    hours: h,
    connections,
    recent: activeOnly ? [] : mapped,
  };
}

// Per-device 30-day access history for the "最近访问" view.  The session
// sampler retains 30 days of rows; this API pages through them without
// loading the whole month into the discovery poll.
export function getDeviceAccessHistory({
  deviceKey = '', sourceIp = '', hours = 720, limit = 50, offset = 0, q = '',
} = {}) {
  const key = String(deviceKey || '').trim();
  const ip = String(sourceIp || '').trim();
  if (!key && !ip) throw new Error('缺少设备标识');
  const h = Math.max(1, Math.min(720, Number(hours) || 720));
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const query = String(q || '').trim().slice(0, 120);
  const now = Date.now();
  const reset = resetState();
  const clearedFrom = reset.resetAt ? startOfNextHour(reset.resetAt) : 0;
  const from = Math.max(now - h * 3600 * 1000, clearedFrom);
  const interval = _connSample.intervalMs || CONN_SAMPLE_MS;
  const activeCutoff = now - Math.max(3 * interval, 20000);
  const where = [];
  const params = [];
  if (key) {
    where.push("(device_key = ? OR (COALESCE(device_key,'') = '' AND source_ip = ?))");
    params.push(key, ip);
  } else {
    where.push('source_ip = ?');
    params.push(ip);
  }
  where.push('last_seen_at >= ?');
  params.push(new Date(from).toISOString());
  if (query) {
    const needle = query.toLowerCase();
    where.push('(instr(LOWER(host), ?) > 0 OR instr(LOWER(destination_ip), ?) > 0)');
    params.push(needle, needle);
  }
  const whereSql = where.join(' AND ');
  const database = db();
  const total = Number(database.prepare(
    `SELECT COUNT(*) AS c FROM connection_sessions WHERE ${whereSql}`
  ).get(...params).c || 0);
  const rows = database.prepare(
    `SELECT * FROM connection_sessions WHERE ${whereSql}
     ORDER BY last_seen_at DESC, start_at DESC LIMIT ? OFFSET ?`
  ).all(...params, lim, off);
  const sessions = rows.map((r) => {
    const startMs = parseTimeMs(r.start_at) || parseTimeMs(r.last_seen_at);
    const lastMs = parseTimeMs(r.last_seen_at);
    const closedMs = parseTimeMs(r.closed_at);
    const active = !r.closed_at && lastMs >= activeCutoff;
    const endMs = closedMs || now;
    return {
      id: r.conn_id,
      startAt: r.start_at,
      startMs,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      lastSeenMs: lastMs,
      closedAt: r.closed_at || null,
      active,
      durationMs: Math.max(0, endMs - startMs),
      deviceKey: r.device_key,
      deviceName: r.device_name,
      sourceIp: r.source_ip,
      sourcePort: r.source_port,
      host: r.host,
      destinationIp: r.destination_ip,
      destinationPort: r.destination_port,
      fakeIp: r.fake_ip,
      network: r.network,
      inboundType: r.inbound_type,
      chains: parseJsonList(r.chains_json),
      rule: r.rule,
      upload: Number(r.upload) || 0,
      download: Number(r.download) || 0,
      bytes: (Number(r.upload) || 0) + (Number(r.download) || 0),
    };
  });
  return {
    at: new Date(now).toISOString(),
    deviceKey: key,
    sourceIp: ip,
    hours: h,
    from: new Date(from).toISOString(),
    retentionHours: 720,
    intervalMs: interval,
    total,
    limit: lim,
    offset: off,
    q: query,
    sessions,
  };
}

function makeSessionSummary() {
  return {
    sessionCount: 0, activeConns: 0, latestStartMs: 0, lastSeenMs: 0,
    activeDurationMs: 0, longestDurationMs: 0,
  };
}

function addSessionToSummary(summary, row, now, activeCutoff) {
  const startMs = parseTimeMs(row.start_at) || parseTimeMs(row.last_seen_at);
  const lastMs = parseTimeMs(row.last_seen_at);
  const closedMs = parseTimeMs(row.closed_at);
  const active = !row.closed_at && lastMs >= activeCutoff;
  const endMs = closedMs || now;
  summary.sessionCount += 1;
  if (active) {
    summary.activeConns += 1;
    summary.activeDurationMs = Math.max(summary.activeDurationMs, Math.max(0, now - startMs));
  }
  if (startMs > summary.latestStartMs) summary.latestStartMs = startMs;
  if (lastMs > summary.lastSeenMs) summary.lastSeenMs = lastMs;
  summary.longestDurationMs = Math.max(summary.longestDurationMs, Math.max(0, endMs - startMs));
}

function readConnectionSessionSummary(effectiveFrom) {
  const now = Date.now();
  const interval = _connSample.intervalMs || CONN_SAMPLE_MS;
  const activeCutoff = now - Math.max(3 * interval, 20000);
  const rows = db().prepare(
    'SELECT source_ip,host,start_at,last_seen_at,closed_at FROM connection_sessions WHERE last_seen_at >= ?'
  ).all(new Date(effectiveFrom).toISOString());
  const byIp = new Map();
  const byIpH = new Map();
  const byHost = new Map();
  const add = (map, key, row) => {
    if (!key) return;
    let s = map.get(key);
    if (!s) { s = makeSessionSummary(); map.set(key, s); }
    addSessionToSummary(s, row, now, activeCutoff);
  };
  for (const row of rows) {
    const ip = String(row.source_ip || '');
    const host = normalizeHost(row.host || '');
    add(byIp, ip, row);
    add(byIpH, ip + '|' + host, row);
    add(byHost, host, row);
  }
  const finalize = (s) => s ? {
    sessionCount: s.sessionCount,
    activeConns: s.activeConns,
    latestStartAt: s.latestStartMs ? new Date(s.latestStartMs).toISOString() : null,
    lastSeenAt: s.lastSeenMs ? new Date(s.lastSeenMs).toISOString() : null,
    activeDurationMs: s.activeDurationMs,
    longestDurationMs: s.longestDurationMs,
  } : {
    sessionCount: 0, activeConns: 0, latestStartAt: null, lastSeenAt: null,
    activeDurationMs: 0, longestDurationMs: 0,
  };
  return {
    rowCount: rows.length,
    forIp: (ip) => finalize(byIp.get(String(ip || ''))),
    forHost: (host) => finalize(byHost.get(normalizeHost(host))),
    forIpH: (ip, host) => finalize(byIpH.get(String(ip || '') + '|' + normalizeHost(host))),
  };
}

export async function getDiscovery({ hours = 168, includeDisabled = true, force = false } = {}) {
  const reset = resetState();
  const statsAt = Date.now();
  const windowStart = statsAt - hours * 3600 * 1000;
  const clearedFrom = reset.resetAt ? startOfNextHour(reset.resetAt) : 0;
  const effectiveFrom = Math.max(windowStart, clearedFrom);
  const idx = await getIndex({ force });
  let clients = [];
  try { clients = await openbox.getClients(); } catch {}
  const leases = readDhcpLeases();
  const neighbors6 = readIpv6Neighbors();
  let traffic;
  try {
    traffic = readOpenBoxTraffic(hours, reset.resetHour);
  } catch (e) {
    traffic = { clientHost: [], clientNode: [], client: [], error: e.message };
  }
  const sessionSummary = readConnectionSessionSummary(effectiveFrom);
  const devicePolicies = listDevicePolicies();
  const deviceItemPolicies = listDeviceItemPolicies();
  const deviceGroupPolicies = listDeviceGroupPolicies();
  const deviceLabels = new Map(listDeviceLabels().map((l) => [l.device_key, l.name]));
  const byKey = new Map();
  const ensureDevice = (ip, mac, name) => {
    const l = leases.byIp.get(ip) || (mac ? leases.byMac.get(mac) : null) || {};
    const m = (mac || l.mac || '').toLowerCase();
    const key = m ? 'mac:' + m : 'ip:' + ip;
    let d = byKey.get(key);
    if (!d) {
      d = {
        key, ip: ip || l.ip || '', mac: m, name: name || l.name || '',
        up: 0, down: 0, conns: 0, hosts: new Map(), nodes: new Map(), lastBucket: '',
      };
      byKey.set(key, d);
    }
    if (!d.ip && ip) d.ip = ip;
    if (!d.mac && m) d.mac = m;
    if (!d.name && (name || l.name)) d.name = name || l.name;
    return d;
  };
  for (const c of clients) {
    if (c.ip && !isLoopbackIp(c.ip)) {
      const d = ensureDevice(c.ip, c.mac || '', c.name || '');
      d.online = true;
    }
  }
  for (const [ip, rec] of leases.byIp) {
    if (!isLoopbackIp(ip)) ensureDevice(ip, rec.mac || '', rec.name || '');
  }

  const hostAgg = new Map();
  for (const row of traffic.clientHost || []) {
    const [ip, host] = String(row.key || '').split('\t');
    if (!ip || !host || isLoopbackIp(ip)) continue;
    const d = ensureDevice(ip, '', '');
    d.up += row.up || 0;
    d.down += row.down || 0;
    d.conns += row.conns || 0;
    if (!d.lastBucket || row.day > d.lastBucket) d.lastBucket = row.day;
    let h = d.hosts.get(host);
    if (!h) { h = { host, up: 0, down: 0, conns: 0, lastBucket: '' }; d.hosts.set(host, h); }
    h.up += row.up || 0; h.down += row.down || 0; h.conns += row.conns || 0;
    if (!h.lastBucket || row.day > h.lastBucket) h.lastBucket = row.day;
    let g = hostAgg.get(host);
    if (!g) { g = { host, up: 0, down: 0, conns: 0, devices: new Set(), lastBucket: '' }; hostAgg.set(host, g); }
    g.up += row.up || 0; g.down += row.down || 0; g.conns += row.conns || 0;
    if (!g.lastBucket || row.day > g.lastBucket) g.lastBucket = row.day;
    g.devices.add(d.key);
  }
  for (const row of traffic.clientNode || []) {
    const [ip, node] = String(row.key || '').split('\t');
      if (!ip || !node || isLoopbackIp(ip)) continue;
    const d = ensureDevice(ip, '', '');
    d.nodes.set(node, (d.nodes.get(node) || 0) + (row.down || 0) + (row.up || 0));
  }
  for (const row of traffic.client || []) {
    const ip = String(row.key || '');
    if (!ip || isLoopbackIp(ip)) continue;
    const d = ensureDevice(ip, '', '');
    if (!d.up && !d.down) {
      d.up = row.up || 0;
      d.down = row.down || 0;
    }
    if (!d.conns) d.conns = row.conns || 0;
  }

  const classify = (host) => matchHost(host, idx);
  const deviceHosts = (d) => {
    const arr = [...d.hosts.values()].sort((a, b) => (b.down + b.up) - (a.down + a.up));
    const hostLimit = hours >= 168 ? WEEK_MAX_HOSTS_PER_DEVICE : MAX_HOSTS_PER_DEVICE;
    const classified = arr.map((h) => {
      const s = sessionSummary.forIpH(d.ip, h.host);
      const bucketAt = hourKeyToIso(h.lastBucket);
      return {
        ...h,
        bytes: h.up + h.down,
        match: classify(h.host),
        suggestedDomain: isIp(h.host) ? '' : registrableDomain(h.host),
        lastBucketAt: bucketAt,
        sessionCount: s.sessionCount,
        activeConns: s.activeConns,
        latestStartAt: s.latestStartAt,
        lastSeenAt: s.lastSeenAt || bucketAt || null,
        activeDurationMs: s.activeDurationMs,
        longestDurationMs: s.longestDurationMs,
      };
    });
    const unknown = classified.filter((h) => !h.match.matched);
    return {
      hosts: classified.slice(0, hostLimit),
      hostCount: classified.length,
      unknownHostCount: unknown.length,
      unknownBytes: unknown.reduce((sum, h) => sum + (h.bytes || 0), 0),
    };
  };
  const ipv4OfSource = (value) => {
    const m = /^(.+)\/32$/.exec(String(value || '').trim());
    return m && net.isIP(m[1]) === 4 ? m[1] : '';
  };
  const ipv6OfSource = (value) => {
    const m = /^(.+)\/128$/.exec(String(value || '').trim());
    return m && net.isIP(m[1]) === 6 ? m[1] : '';
  };
  const sourceHasIp = (policy, ip) => Boolean(ip) && (policy.sources || []).some((s) => ipv4OfSource(s) === ip);
  const policyMatchesIdentity = (p, identity) =>
    p.device_key === identity.key ||
    (identity.ip && sourceHasIp(p, identity.ip)) ||
    (identity.mac && (p.macs || []).includes(identity.mac));
  const policyForDevice = (list, identity) => list.find((p) => policyMatchesIdentity(p, identity)) || null;
  const policiesForDevice = (list, identity) => list.filter((p) => policyMatchesIdentity(p, identity));
  const devices = [...byKey.values()].sort((a, b) => (b.down + b.up) - (a.down + a.up)).map((d) => {
    const identity = { key: d.key, ip: d.ip, mac: d.mac };
    const policy = policyForDevice(devicePolicies, identity);
    const itemPolicies = policiesForDevice(deviceItemPolicies, identity);
    const groupPolicies = policiesForDevice(deviceGroupPolicies, identity);
    const topNodes = [...d.nodes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([node, bytes]) => ({ node, bytes }));
    const ipv6s = ipv6ForMac(d.mac, neighbors6);
    const ipv6Globals = ipv6s.filter((x) => x.scope === 'global' || x.scope === 'ula').map((x) => x.addr);
    const ipv6Observed = ipv6s.filter((x) => !x.derived).map((x) => x.addr);
    const hh = deviceHosts(d);
    const s = sessionSummary.forIp(d.ip);
    const bucketAt = hourKeyToIso(d.lastBucket);
    const customName = deviceLabels.get(d.key) || (d.ip ? (deviceLabels.get('ip:' + d.ip) || '') : '');
    return {
      key: d.key, ip: d.ip, mac: d.mac, name: customName || d.name, origName: d.name,
      customName, online: Boolean(d.online),
      up: d.up, down: d.down, bytes: d.up + d.down, conns: d.conns,
      lastBucketAt: bucketAt,
      sessionCount: s.sessionCount,
      activeConns: s.activeConns,
      latestStartAt: s.latestStartAt,
      lastSeenAt: s.lastSeenAt || bucketAt || null,
      activeDurationMs: s.activeDurationMs,
      longestDurationMs: s.longestDurationMs,
      ipv4s: d.ip ? [d.ip] : [],
      ipv6: ipv6s[0]?.addr || '',
      ipv6s,
      ipv6Globals,
      ipv6Observed,
      hosts: hh.hosts,
      hostCount: hh.hostCount,
      unknownHostCount: hh.unknownHostCount,
      unknownBytes: hh.unknownBytes,
      nodes: topNodes,
      policy,
      policyKey: policy?.device_key || '',
      itemPolicies,
      groupPolicies,
    };
  });

  // Devices added by the user keep their base policy even with no traffic in
  // the current window.  Show them in the device list so the device-first
  // three-layer flow has a stable entry point.
  const associatedPolicyKeys = new Set();
  for (const dv of devices) {
    if (dv.policy) associatedPolicyKeys.add(dv.policy.device_key);
    for (const p of dv.itemPolicies) associatedPolicyKeys.add(p.device_key);
    for (const p of dv.groupPolicies) associatedPolicyKeys.add(p.device_key);
  }
  for (const policy of devicePolicies) {
    if (associatedPolicyKeys.has(policy.device_key)) continue;
    const ipv4s = [...new Set((policy.sources || []).map(ipv4OfSource).filter(Boolean))];
    const ipv6Globals = [...new Set((policy.sources || []).map(ipv6OfSource).filter(Boolean))];
    const mac = (policy.macs || [])[0] || (String(policy.device_key || '').startsWith('mac:') ? String(policy.device_key).slice(4) : '');
    const ip = ipv4s[0] || '';
    const identity = { key: policy.device_key, ip, mac };
    const itemPolicies = policiesForDevice(deviceItemPolicies, identity);
    const groupPolicies = policiesForDevice(deviceGroupPolicies, identity);
    const customName = deviceLabels.get(policy.device_key) || (ip ? (deviceLabels.get('ip:' + ip) || '') : '');
    devices.push({
      key: policy.device_key, ip, mac, name: customName || policy.name || ip || policy.device_key,
      origName: policy.name || '', customName, online: false,
      up: 0, down: 0, bytes: 0, conns: 0, lastBucketAt: '',
      sessionCount: 0, activeConns: 0, latestStartAt: null, lastSeenAt: null,
      activeDurationMs: 0, longestDurationMs: 0,
      ipv4s, ipv6: '', ipv6s: [], ipv6Globals, ipv6Observed: [],
      hosts: [], hostCount: 0, unknownHostCount: 0, unknownBytes: 0, nodes: [],
      policy, policyKey: policy.device_key, itemPolicies, groupPolicies, managedOnly: true,
    });
  }

  const hosts = [...hostAgg.values()].map((g) => {
    const m = classify(g.host);
    const s = sessionSummary.forHost(g.host);
    const bucketAt = hourKeyToIso(g.lastBucket);
    return {
      host: g.host, up: g.up, down: g.down, bytes: g.up + g.down, conns: g.conns,
      lastBucketAt: bucketAt,
      sessionCount: s.sessionCount,
      activeConns: s.activeConns,
      latestStartAt: s.latestStartAt,
      lastSeenAt: s.lastSeenAt || bucketAt || null,
      activeDurationMs: s.activeDurationMs,
      longestDurationMs: s.longestDurationMs,
      devices: [...g.devices], match: m,
      type: isIp(g.host) ? 'ip' : 'domain',
      suggestedDomain: isIp(g.host) ? '' : registrableDomain(g.host),
      unknown: !m.matched,
    };
  }).sort((a, b) => b.bytes - a.bytes);

  return {
    at: new Date().toISOString(),
    statsAt: new Date(statsAt).toISOString(),
    hours,
    windowFrom: new Date(windowStart).toISOString(),
    from: new Date(effectiveFrom).toISOString(),
    clearedAt: reset.clearedAt,
    resumeAt: reset.resumeAt,
    devices,
    hosts,
    unknownHosts: hosts.filter((h) => h.unknown),
    hostCount: hosts.length,
    unknownHostCount: hosts.filter((h) => h.unknown).length,
    index: {
      at: idx.at,
      policyCount: idx.policies.length,
      itemCount: Object.keys(idx.items.meta).length,
      warnings: idx.warnings,
    },
    trafficError: traffic.error || null,
    clientsAvailable: clients.length,
    sessionSampler: {
      at: _connSample.at ? new Date(_connSample.at).toISOString() : null,
      intervalMs: _connSample.intervalMs || CONN_SAMPLE_MS,
      lastError: _connSample.lastError || '',
      sampledSessions: sessionSummary.rowCount,
    },
  };
}

const MONTH_INDEX = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};
const TX_LINE_RE = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+dnsmasq\[(\d+)\]:\s+(\d+)\s+\S+\s+(.*)$/;
const TX_QUERY_RE = /^query\[([A-Za-z0-9]+)\]\s+(\S+)\s+from\s+/i;
const TX_REPLY_RE = /^(?:reply|cached|config)\s+(\S+)\s+is\s+(\S+)/i;

function parseDnsLogTime(mon, day, time) {
  const monN = MONTH_INDEX[mon];
  if (!monN) return 0;
  const [hh, mm, ss] = String(time).split(':').map(Number);
  if (![hh, mm, ss].every(Number.isFinite)) return 0;
  const now = new Date();
  const year = now.getFullYear();
  let at = new Date(year, monN - 1, Number(day), hh, mm, ss).getTime();
  // The log has no year.  If it looks like it is from the future, it belongs
  // to the previous year (e.g. reading December on January 1st).
  if (at > now.getTime() + 2 * 86400 * 1000) {
    at = new Date(year - 1, monN - 1, Number(day), hh, mm, ss).getTime();
  }
  return at;
}

let _dnsAssoc = null;

function dnsLogAssociations() {
  let stat;
  try { stat = fs.statSync(DNS_LOG); } catch {
    return { domainToIps: new Map(), ipToDomains: new Map(), at: 0 };
  }
  if (_dnsAssoc && _dnsAssoc.mtimeMs === stat.mtimeMs && _dnsAssoc.size === stat.size) return _dnsAssoc;
  let text = '';
  try { text = fs.readFileSync(DNS_LOG, 'utf8'); } catch {
    return { domainToIps: new Map(), ipToDomains: new Map(), at: 0 };
  }
  if (text.length > DNS_LOG_MAX_BYTES) {
    text = text.slice(-DNS_LOG_MAX_BYTES);
    const nl = text.indexOf('\n');
    if (nl >= 0) text = text.slice(nl + 1);
  }
  const domainToIps = new Map();
  const ipToDomains = new Map();
  const tx = new Map();
  const add = (map, key, value, at) => {
    if (!key || !value) return;
    let inner = map.get(key);
    if (!inner) { inner = new Map(); map.set(key, inner); }
    inner.set(value, at || 0);
  };
  const addPair = (domain, ip, at) => {
    const d = normalizeHost(domain);
    if (!d || isIp(d) || d.endsWith('.arpa')) return;
    add(domainToIps, d, ip, at);
    add(ipToDomains, ip, d, at);
  };
  for (const line of text.split(/\r?\n/)) {
    const m = TX_LINE_RE.exec(line);
    if (!m) continue;
    const [, mon, day, time, pid, txid, rest] = m;
    const at = parseDnsLogTime(mon, day, time);
    const q = TX_QUERY_RE.exec(rest);
    if (q) {
      tx.set(pid + ':' + txid, { domain: normalizeHost(q[2]), at });
      continue;
    }
    const r = TX_REPLY_RE.exec(rest);
    if (!r) continue;
    const answer = r[2];
    if (!isIp(answer)) continue;
    const name = normalizeHost(r[1]);
    addPair(name, answer, at);
    // A CNAME chain answers under the CNAME target's name; link the answer
    // back to the originally queried name so domain -> IP lookup still works.
    const original = tx.get(pid + ':' + txid);
    if (original && original.domain && original.domain !== name) {
      addPair(original.domain, answer, at);
    }
  }
  _dnsAssoc = { domainToIps, ipToDomains, at: Date.now(), mtimeMs: stat.mtimeMs, size: stat.size };
  return _dnsAssoc;
}

function dnsResolver() {
  // A fresh Resolver per lookup avoids keeping a timed-out c-ares channel
  // around for the next user query.
  const resolver = new Resolver();
  try { resolver.setServers([DNS_SERVER]); } catch {}
  return resolver;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error('DNS 查询超时');
      e.code = 'ETIMEOUT';
      reject(e);
    }, ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function liveLookupIps(host) {
  const resolver = dnsResolver();
  return Promise.allSettled([
    withTimeout(resolver.resolve4(host), 3500),
    withTimeout(resolver.resolve6(host), 3500),
  ]).then((results) => {
    const ips = [];
    let error = '';
    for (const r of results) {
      if (r.status === 'fulfilled') {
        for (const ip of r.value || []) if (ip && !ips.includes(ip)) ips.push(ip);
      } else if (!error) {
        error = r.reason?.code || r.reason?.message || 'DNS 解析失败';
      }
    }
    return { ips, error: ips.length ? '' : error };
  });
}

function liveReverse(ip) {
  return withTimeout(dnsResolver().reverse(ip), 3500)
    .then((names) => (names || []).map(normalizeHost).filter(Boolean))
    .catch((e) => {
      const err = new Error(e?.code || e?.message || 'PTR 查询失败');
      err.liveError = e?.code || e?.message || 'PTR 查询失败';
      throw err;
    });
}

/**
 * One-click association lookup for the discovery page.
 *
 * - domain -> associated IPv4/IPv6 (DNS query log history + live resolution)
 * - IP     -> associated domains (DNS query log history + live PTR)
 */
export async function lookupHost({ host, hours = 168, live = true } = {}) {
  const h = normalizeHost(host);
  if (!h) throw new Error('缺少域名或 IP');
  const isIpHost = isIp(h);
  const wantedHours = Math.max(1, Math.min(720, Number(hours) || 168));
  const reset = resetState();
  const windowStart = Date.now() - wantedHours * 3600 * 1000;
  const clearedFrom = reset.resetAt ? startOfNextHour(reset.resetAt) : 0;
  const from = Math.max(windowStart, clearedFrom);
  const assoc = dnsLogAssociations();
  const result = {
    host: h,
    isIp: isIpHost,
    hours: wantedHours,
    from: new Date(from).toISOString(),
    clearedAt: reset.clearedAt,
    resumeAt: reset.resumeAt,
    ips: [],
    domains: [],
    liveError: '',
  };

  const put = (map, value) => {
    if (!value || map.has(value)) return map.get(value);
    const item = { live: false, history: false, lastSeen: null };
    map.set(value, item);
    return item;
  };
  const markHistory = (item, at) => {
    item.history = true;
    if (at && (!item.lastSeen || at > item.lastSeen)) item.lastSeen = at;
  };

  if (isIpHost) {
    const byDomain = new Map();
    const hist = assoc.ipToDomains.get(h);
    if (hist) {
      for (const [domain, at] of hist) {
        if (at && at < from) continue;
        markHistory(put(byDomain, domain), at);
      }
    }
    if (live) {
      try {
        for (const name of await liveReverse(h)) {
          const item = put(byDomain, name);
          if (item) item.live = true;
        }
      } catch (e) {
        result.liveError = e.liveError || e.message || '';
      }
    }
    result.domains = [...byDomain.entries()].map(([domain, x]) => ({
      domain, live: x.live, history: x.history,
      lastSeen: x.lastSeen ? new Date(x.lastSeen).toISOString() : null,
    })).sort((a, b) => (Number(b.history) - Number(a.history))
      || (Number(b.live) - Number(a.live))
      || a.domain.localeCompare(b.domain));
  } else {
    const byIp = new Map();
    const hist = assoc.domainToIps.get(h);
    if (hist) {
      for (const [ip, at] of hist) {
        if (at && at < from) continue;
        markHistory(put(byIp, ip), at);
      }
    }
    if (live) {
      const liveResult = await liveLookupIps(h);
      result.liveError = liveResult.error || '';
      for (const ip of liveResult.ips) put(byIp, ip).live = true;
    }
    result.ips = [...byIp.entries()].map(([ip, x]) => ({
      ip, live: x.live, history: x.history,
      lastSeen: x.lastSeen ? new Date(x.lastSeen).toISOString() : null,
    })).sort((a, b) => (Number(b.live) - Number(a.live))
      || (Number(b.history) - Number(a.history))
      || a.ip.localeCompare(b.ip));
  }
  return result;
}

export function invalidateIndex() {
  _index = null;
  _indexPromise = null;
}
