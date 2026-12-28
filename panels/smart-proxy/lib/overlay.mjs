// Safe OpenBox routing overlay.
//
// The OpenBox panel on this router regenerates config.json from its own database
// profile when it deploys, which can overwrite this overlay.  The historical
// pending TUN settings were removed from that profile on 2026-12-24, but this
// firmware is still only validated in redirect mode.  This module never asks
// the panel to deploy.  Instead it patches the redirect config
// in-place (nodes, auto groups, route rules, DNS rules), validates it with the
// sing-box binary, restarts the kernel through its init script, and only then
// updates config.json.GOOD.  All inserted rules carry "invert": false so they
// can be removed again without relying solely on local state.

import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  listItems, listCategories, listDevicePolicies, listDeviceItemPolicies, listDeviceGroupPolicies,
  getSetting, setSetting, saveSnapshot, getSnapshot, latestSnapshots, audit,
} from './db.mjs';
import { openboxKernelInfo } from './openbox.mjs';
import { GITHUB_DNS_SUFFIXES, GITHUB_HOSTS_SERVER_TAG } from './github-accel.mjs';

const execFileAsync = promisify(execFile);

const CONFIG_FILE = process.env.OPENBOX_CONFIG || '/opt/open-box/etc/config.json';
const GOOD_FILE = process.env.OPENBOX_GOOD || '/opt/open-box/etc/config.json.GOOD';
const CANDIDATE_FILE = process.env.OPENBOX_CANDIDATE || '/opt/open-box/etc/config.candidate.json';
const OPENBOX_DB = process.env.OPENBOX_DB || '/opt/open-box/data/openbox.sqlite';
const SINGBOX = process.env.SINGBOX_BIN || '/opt/open-box/bin/sing-box';
const GEO_CACHE = process.env.OPENBOX_GEO_CACHE || '/opt/open-box/data/geo-cache';
const INITD = process.env.OPENBOX_INITD || '/etc/init.d/openbox';
const AUTO_PREFIX = 'SP-自动-';
const DNS_DIRECT = 'dns-direct';
const DNS_PROXY = 'dns-proxy';
const APPLIED_HASH_KEY = 'overlay_applied_hash';
const STATE_KEY = 'overlay_state';
const LAST_SNAPSHOT_KEY = 'overlay_last_snapshot';
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function priorityOf(value) {
  if (value === null || value === undefined || value === '') return 100;
  const n = Number(value);
  return Number.isFinite(n) ? n : 100;
}

// Effective application-library tier.  This is deliberately independent of
// the numeric priority: a broad ranking/aggregate rule must never outrank an
// explicit app rule just because someone entered a smaller number.
function itemTier(it) {
  if (it.force_global === 1 || it.force_global === true || it.force_global === '1') return 0;
  const kind = String(it.kind || '');
  if (kind === 'auto-collect') return 3;
  if (kind === 'ranking') return 2;
  return 1;
}

const TIER_LABELS = ['全局强制', '显式应用', '应用库组/聚合规则', '自动归集'];

function tierLabel(tier) {
  return TIER_LABELS[tier] || '显式应用';
}

function resolveOutboundTarget(mode, value, subscription, ctx) {
  const m = String(mode || 'policy');
  if (m === 'direct') return '直连';
  if (m === 'reject') return '拒绝';
  if (m === 'policy') {
    const tag = String(value || '').trim();
    if (!ctx.policySet.has(tag)) throw new Error(`目标策略「${tag}」不存在`);
    return tag;
  }
  if (m === 'group') {
    const tag = String(value || '').trim();
    if (!ctx.groupTags.has(tag)) throw new Error(`节点组「${tag}」不存在`);
    return tag;
  }
  if (m === 'node') {
    const tag = String(value || '').trim();
    if (!ctx.nodeTags.has(tag)) throw new Error(`节点「${tag}」不存在`);
    return tag;
  }
  if (m === 'auto_all') {
    const tag = ctx.autoMap.get('all');
    if (!tag) throw new Error('没有可用节点，无法创建全部节点的自动优选组');
    return tag;
  }
  if (m === 'auto_sub') {
    const tag = ctx.autoMap.get('sub:' + (subscription || ''));
    if (!tag) throw new Error(`订阅 ${subscription || ''} 没有可用节点`);
    return tag;
  }
  if (m === 'inherit') throw new Error('“沿用原策略”需要按应用条目解析');
  throw new Error(`未知目标模式: ${m}`);
}

function resolveItemTargetOutbound(item, ctx) {
  const spec = effectiveItemTargetSpec(item, ctx.categoryById);
  if (!spec) {
    const cat = ctx.categoryById?.get(item.category_id);
    throw new Error(`应用库组「${cat?.name || item.category_id || '未分类'}」没有默认目标`);
  }
  return resolveOutboundTarget(spec.target_mode, spec.target_value, spec.target_subscription, ctx);
}

function effectiveCategoryTarget(categoryId, categoryById) {
  let cur = categoryById?.get(categoryId);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.target_mode) {
      return {
        target_mode: String(cur.target_mode),
        target_value: String(cur.target_value || ''),
        target_subscription: String(cur.target_subscription || ''),
        category_id: cur.id,
        category_name: cur.name || cur.id,
      };
    }
    cur = cur.parent_id ? categoryById.get(cur.parent_id) : null;
  }
  return null;
}

function effectiveItemTargetSpec(item, categoryById) {
  const mode = String(item.target_mode || 'group');
  if (mode !== 'category') {
    return {
      target_mode: mode,
      target_value: item.target_value || '',
      target_subscription: item.target_subscription || '',
    };
  }
  return effectiveCategoryTarget(item.category_id, categoryById);
}

function sourceCidr(value) {
  const s = String(value || '').trim();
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

let _applyChain = Promise.resolve();

// ---------------------------------------------------------------------------
// Basic helpers
// ---------------------------------------------------------------------------

export function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
  return JSON.stringify(value);
}

function sha(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeDomain(value) {
  return String(value || '').trim().toLowerCase().replace(/^\./, '');
}

function addUnique(set, value) {
  const v = String(value || '').trim();
  if (v) set.add(v);
}

function parsePorts(value, ports, ranges, errors, itemName) {
  for (const raw of String(value || '').split(',')) {
    const v = raw.trim();
    if (!v) continue;
    if (/^\d+$/.test(v)) {
      const n = Number(v);
      if (n >= 1 && n <= 65535) ports.add(n);
      else errors.push(`「${itemName}」的端口 ${v} 超出范围`);
      continue;
    }
    const m = v.match(/^(\d+)\s*[-:]\s*(\d+)$/);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]);
      if (a >= 1 && b <= 65535 && a <= b) ranges.add(`${a}:${b}`);
      else errors.push(`「${itemName}」的端口范围 ${v} 无效`);
      continue;
    }
    errors.push(`「${itemName}」的端口值无效: ${v}`);
  }
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, obj) {
  const text = JSON.stringify(obj);
  const tmp = file + '.splm.tmp';
  fs.writeFileSync(tmp, text);
  try { fs.chmodSync(tmp, fs.statSync(file).mode & 0o777); } catch { try { fs.chmodSync(tmp, 0o644); } catch {} }
  fs.renameSync(tmp, file);
}

function isRedirectConfig(config) {
  if (!config || typeof config !== 'object') return false;
  if (!Array.isArray(config.inbounds) || !Array.isArray(config.route?.rules)) return false;
  if (config.inbounds.some((i) => i && i.type === 'tun')) return false;
  if (!config.inbounds.some((i) => i && i.type === 'redirect')) return false;
  if (config.route.final === 'dns-direct') return false;
  return true;
}

function isTunConfig(config) {
  if (!config || typeof config !== 'object') return false;
  if (!Array.isArray(config.inbounds) || !Array.isArray(config.route?.rules)) return false;
  if (!config.inbounds.some((i) => i && i.type === 'tun')) return false;
  if (config.route.final === 'dns-direct') return false;
  return true;
}

function isSupportedConfig(config) {
  return isRedirectConfig(config) || isTunConfig(config);
}

export function readBaseConfig() {
  const current = readJsonFile(CONFIG_FILE);
  const good = readJsonFile(GOOD_FILE);
  if (isSupportedConfig(current)) return { config: clone(current), source: 'current', current, good };
  if (isSupportedConfig(good)) return { config: clone(good), source: 'good', current, good };
  throw new Error('OpenBox 的 config.json 与 config.json.GOOD 都不是可用的 redirect/TUN 配置');
}

function readPanelData() {
  const db = new DatabaseSync(OPENBOX_DB, { readOnly: true });
  try {
    const get = (key) => {
      const row = db.prepare('SELECT value FROM app_storage WHERE key=?').get(key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    };
    return {
      nodes: get('openbox/nodes') || [],
      subscriptions: get('openbox/subscriptions') || [],
      selections: get('openbox/selections') || {},
      profile: get('openbox/profile') || {},
    };
  } finally {
    try { db.close(); } catch {}
  }
}

function enabledSubscriptions(panel) {
  const arr = Array.isArray(panel.subscriptions) ? panel.subscriptions : [];
  return arr.filter((s) => s && s.id && s.enabled !== false && s.enabled !== 0);
}

function buildNodeData(panel, warnings) {
  const subs = enabledSubscriptions(panel);
  const subById = new Map(subs.map((s) => [s.id, s]));
  const candidates = (Array.isArray(panel.nodes) ? panel.nodes : []).filter((n) => n && n.tag);
  const all = [];
  const subNodes = new Map(subs.map((s) => [s.id, []]));
  const extra = [];
  for (const n of candidates) {
    if (!n.type || !n.server || n.server_port == null) {
      warnings.push(`节点 ${n.tag} 缺少类型/地址/端口，已跳过`);
      continue;
    }
    const node = { tag: n.tag, type: n.type, server: n.server, server_port: n.server_port, fields: n.fields || {}, region: n.regionName || n.region || '', subscriptionId: n.subscriptionId || '', subscription: n.subscription || '' };
    all.push(node);
    if (node.subscriptionId && subNodes.has(node.subscriptionId)) subNodes.get(node.subscriptionId).push(node);
    else if (!node.subscriptionId) extra.push(node);
  }
  const subList = subs.map((s) => ({ id: s.id, name: s.name || s.id, nodes: (subNodes.get(s.id) || []) }));
  if (extra.length) subList.push({ id: '', name: '未归属订阅', nodes: extra });
  // Keep only subscriptions that actually have usable nodes. An empty
  // subscription cannot power an auto group.
  const usableSubs = subList.filter((s) => s.nodes.length);
  return { subs: usableSubs, allNodes: all };
}

function policyNamesFrom(panel, config, warnings) {
  const known = ['Speed', 'AI', 'Youtube', 'TikTok', 'Netflix', 'Github', 'Google', 'Microsoft', 'Apple', 'Games', '国外', '国内', '其他'];
  const profile = panel.profile || {};
  const names = [];
  const add = (n) => {
    if (!n) return;
    const name = String(n).trim();
    if (name && !names.includes(name)) names.push(name);
  };
  const routing = profile.routing || {};
  for (const p of routing.policies || []) add(p && p.name);
  add(routing.fallbackName);
  if (!names.length) {
    warnings.push('OpenBox 面板 profile 中没有找到分流策略，使用已知策略名回退');
    for (const n of known) add(n);
  }
  const outboundTags = new Set((config.outbounds || []).map((o) => o.tag));
  return names.filter((n) => outboundTags.has(n));
}

function nodeReferenced(config, tag) {
  for (const o of config.outbounds || []) {
    if (!o || o.tag === tag) continue;
    if (Array.isArray(o.outbounds) && o.outbounds.includes(tag)) return true;
  }
  for (const r of config.route?.rules || []) {
    if (r && r.outbound === tag) return true;
  }
  return false;
}

// Nodes are loaded on demand.  Adding all 165 subscription nodes up front made
// sing-box's start-up memory spike and caused the health guard to restart the
// kernel under load.  Only nodes referenced by the current library (manual
// target or an auto group) are kept in the running config.
function addRequiredNodes(config, nodeData, requiredTags, previousOwned, warnings) {
  const nodeByTag = new Map(nodeData.allNodes.map((n) => [n.tag, n]));
  const present = new Map((config.outbounds || []).map((o) => [o.tag, o]));
  const owned = new Set((previousOwned || []).filter((t) => present.has(t)));
  for (const tag of [...owned]) {
    if (requiredTags.has(tag)) continue;
    if (nodeReferenced(config, tag)) continue;
    const idx = config.outbounds.findIndex((o) => o.tag === tag);
    if (idx >= 0) {
      if (config.outbounds[idx].server) config.outbounds.splice(idx, 1);
      owned.delete(tag);
      present.delete(tag);
    }
  }
  const added = [];
  const dnsTags = new Set((config.dns?.servers || []).map((s) => s.tag));
  for (const tag of requiredTags) {
    if (present.has(tag)) continue;
    const node = nodeByTag.get(tag);
    if (!node) {
      warnings.push(`所需节点 ${tag} 不在已启用的订阅中`);
      continue;
    }
    if (!node.type || !node.server || node.server_port == null) {
      warnings.push(`节点 ${tag} 定义不完整，已跳过`);
      continue;
    }
    const resolver = node.subscriptionId && dnsTags.has('dns-sub-' + node.subscriptionId)
      ? 'dns-sub-' + node.subscriptionId
      : DNS_DIRECT;
    const out = { ...node.fields, tag, type: node.type, server: node.server, server_port: node.server_port };
    if (!out.domain_resolver) out.domain_resolver = resolver;
    config.outbounds.push(out);
    present.set(tag, out);
    owned.add(tag);
    added.push(tag);
  }
  return { added, ownedNodeTags: [...owned].sort() };
}

function stripOverlay(config) {
  if (Array.isArray(config.route?.rules)) {
    config.route.rules = config.route.rules.filter((r) => !(r && r.invert === false));
  }
  if (Array.isArray(config.dns?.rules)) {
    config.dns.rules = config.dns.rules.filter((r) => !(r && r.invert === false));
  }
  if (Array.isArray(config.outbounds)) {
    config.outbounds = config.outbounds.filter((o) => !String(o?.tag || '').startsWith(AUTO_PREFIX));
    for (const o of config.outbounds) {
      if (o && o.type === 'selector' && Array.isArray(o.outbounds)) {
        o.outbounds = o.outbounds.filter((x) => !String(x || '').startsWith(AUTO_PREFIX));
      }
    }
  }
  if (Array.isArray(config.dns?.servers)) {
    config.dns.servers = config.dns.servers.filter((s) => s?.tag !== GITHUB_HOSTS_SERVER_TAG);
  }
}

function uniqueTag(base, used) {
  let tag = base;
  let i = 2;
  while (used.has(tag)) tag = `${base}-${i++}`;
  used.add(tag);
  return tag;
}

function planAutoGroups(config, nodeData) {
  const used = new Set((config.outbounds || []).map((o) => o.tag));
  const allTag = uniqueTag(AUTO_PREFIX + '全部', used);
  const subs = nodeData.subs.map((s) => ({ ...s, tag: uniqueTag(AUTO_PREFIX + s.name, used) }));
  return { allTag, allNodes: nodeData.allNodes.map((n) => n.tag), subs };
}

function createAutoGroups(config, plan, neededKeys, policySet) {
  const outboundsByTag = new Map((config.outbounds || []).map((o) => [o.tag, o]));
  const created = [];
  const autoMap = new Map();
  const addGui = (key, tag, members, interval, tolerance) => {
    if (!members.length) return;
    if (outboundsByTag.has(tag)) {
      // Should not happen because planAutoGroups reserved the name.
      return;
    }
    const outbound = {
      type: 'urltest', tag, outbounds: [...members],
      url: 'http://www.gstatic.com/generate_204', interval, tolerance,
      idle_timeout: '12h', interrupt_exist_connections: false,
    };
    config.outbounds.push(outbound);
    outboundsByTag.set(tag, outbound);
    created.push(outbound);
    autoMap.set(key, tag);
  };
  if (neededKeys.has('all')) {
    addGui('all', plan.allTag, plan.allNodes, '300s', 80);
  }
  for (const s of plan.subs) {
    if (neededKeys.has('sub:' + s.id)) {
      addGui('sub:' + s.id, s.tag, s.nodes.map((n) => n.tag), '180s', 50);
    }
  }
  const createdTags = created.map((g) => g.tag);
  // Make the new auto groups selectable from OpenBox's policy selectors.
  for (const o of config.outbounds) {
    if (o.type !== 'selector' || !policySet.has(o.tag)) continue;
    const arr = (o.outbounds || []).filter((x) => !String(x || '').startsWith(AUTO_PREFIX));
    for (const tag of createdTags) if (!arr.includes(tag)) arr.push(tag);
    o.outbounds = arr;
  }
  return { created, createdTags, autoMap };
}

function syncSelections(config, selections) {
  const defaults = {};
  for (const o of config.outbounds || []) {
    if (o.type !== 'selector') continue;
    const members = Array.isArray(o.outbounds) ? o.outbounds : [];
    const chosen = selections && Object.prototype.hasOwnProperty.call(selections, o.tag) ? selections[o.tag] : '';
    if (chosen && members.includes(chosen)) {
      o.default = chosen;
    } else if (!o.default || !members.includes(o.default)) {
      if (members.length) o.default = members[0];
    }
    if (o.default) defaults[o.tag] = o.default;
  }
  return defaults;
}

export function classifyOutbound(tag, byTag, seen = new Set()) {
  if (!tag) return 'proxy';
  if (tag === '直连' || tag === 'direct') return 'direct';
  if (tag === '拒绝' || tag === 'block') return 'reject';
  if (seen.has(tag)) return 'proxy';
  seen.add(tag);
  const o = byTag.get(tag);
  if (!o) return 'proxy';
  if (o.type === 'direct') return 'direct';
  if (o.type === 'block') return 'reject';
  if (o.type === 'selector') {
    const members = Array.isArray(o.outbounds) ? o.outbounds : [];
    const next = o.default && members.includes(o.default) ? o.default : members[0];
    return next ? classifyOutbound(next, byTag, seen) : 'proxy';
  }
  if (o.type === 'urltest' || o.type === 'loadbalance' || o.type === 'failover') {
    const members = Array.isArray(o.outbounds) ? o.outbounds : [];
    if (!members.length) return 'proxy';
    const classes = new Set(members.map((m) => classifyOutbound(m, byTag, new Set(seen))));
    if (classes.size === 1) return [...classes][0];
    if (classes.has('proxy')) return 'proxy';
    if (classes.has('direct')) return 'direct';
    return 'proxy';
  }
  if (o.server) return 'proxy';
  return 'proxy';
}

function resolveRuleSet(config, tag) {
  return (config.route?.rule_set || []).some((r) => r && r.tag === tag);
}

function ensureRuleSet(config, tag, addedRuleSets, errors) {
  if (resolveRuleSet(config, tag)) return true;
  const file = `${GEO_CACHE}/${tag}.srs`;
  if (fs.existsSync(file)) {
    if (!Array.isArray(config.route.rule_set)) config.route.rule_set = [];
    config.route.rule_set.push({ format: 'binary', path: file, tag, type: 'local' });
    addedRuleSets.push(tag);
    return true;
  }
  errors.push(`规则集 ${tag} 不存在，且本地没有 ${file}`);
  return false;
}

function normalizeItemConditions(item, config, addedRuleSets, errors, warnings) {
  const cond = {
    exact: new Set(), suffix: new Set(), keyword: new Set(),
    ipCidr: new Set(), ports: new Set(), portRanges: new Set(),
    ruleSet: new Set(), dnsRuleSet: new Set(), rules: [],
  };
  const name = item.name || item.id;
  for (const r of item.rules || []) {
    const type = String(r.type || '').trim();
    const value = String(r.value || '').trim();
    if (!value) continue;
    if (type === 'domain') {
      const v = normalizeDomain(value);
      if (v) cond.exact.add(v);
    } else if (type === 'domainSuffix') {
      const v = normalizeDomain(value);
      if (v) cond.suffix.add(v);
    } else if (type === 'domainKeyword') {
      const v = value.toLowerCase();
      if (v) cond.keyword.add(v);
    } else if (type === 'ipCidr') {
      if (!/^[0-9a-fA-F:./-]+$/.test(value)) errors.push(`「${name}」的 IP 段无效: ${value}`);
      else cond.ipCidr.add(value);
    } else if (type === 'port') {
      parsePorts(value, cond.ports, cond.portRanges, errors, name);
    } else if (type === 'geosite' || type === 'geoip') {
      if (!/^[A-Za-z0-9_.!@-]+$/.test(value)) {
        errors.push(`「${name}」的 ${type} 名称无效: ${value}`);
        continue;
      }
      const tag = `${type}-${value}`;
      if (!ensureRuleSet(config, tag, addedRuleSets, errors)) continue;
      cond.ruleSet.add(tag);
      if (type === 'geosite') cond.dnsRuleSet.add(tag);
    } else if (type === 'ruleset') {
      if (!/^[A-Za-z0-9_.!@-]+$/.test(value)) {
        errors.push(`「${name}」的规则集名称无效: ${value}`);
        continue;
      }
      if (!resolveRuleSet(config, value)) {
        errors.push(`「${name}」引用的规则集 ${value} 不存在`);
        continue;
      }
      cond.ruleSet.add(value);
      if (value.startsWith('geosite-')) cond.dnsRuleSet.add(value);
    } else if (type === 'ruleUrl') {
      errors.push(`「${name}」使用远程规则链接在当前安全叠加模式下不受支持，请改用 geosite/domain/ip 规则`);
    } else {
      warnings.push(`「${name}」包含未知规则类型 ${type}，已忽略`);
    }
    cond.rules.push({ type, value });
  }
  return cond;
}

function domainRuleMatches(rule, domain) {
  const d = String(domain || '').toLowerCase();
  const v = String(rule.value || '').toLowerCase().replace(/^\./, '');
  if (!d || !v) return false;
  if (rule.type === 'domain') return d === v;
  if (rule.type === 'domainSuffix') return d === v || d.endsWith('.' + v);
  if (rule.type === 'domainKeyword') return d.includes(v);
  return false;
}

function suffixesOverlap(a, b) {
  a = String(a || '').toLowerCase().replace(/^\./, '');
  b = String(b || '').toLowerCase().replace(/^\./, '');
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

function detectConflicts(items, outboundOf, warnings) {
  let count = 0;
  const domainRules = [];
  for (const it of items) {
    for (const r of it.rules || []) {
      if (['domain', 'domainSuffix', 'domainKeyword'].includes(r.type)) {
        domainRules.push({ it, r, outbound: outboundOf.get(it.id) });
      }
    }
  }
  for (let i = 0; i < domainRules.length && count < 30; i++) {
    for (let j = i + 1; j < domainRules.length && count < 30; j++) {
      const A = domainRules[i], B = domainRules[j];
      if (A.it.id === B.it.id || A.outbound === B.outbound) continue;
      // Different priority values are an explicit precedence choice.
      if (itemTier(A.it) !== itemTier(B.it) || priorityOf(A.it.priority) !== priorityOf(B.it.priority)) continue;
      const a = A.r, b = B.r;
      let overlap = false;
      if (a.type === 'domainKeyword' && (b.type === 'domain' || b.type === 'domainSuffix')) {
        overlap = domainRuleMatches(b, a.value) || String(b.value).toLowerCase().includes(String(a.value).toLowerCase()) || String(a.value).toLowerCase().includes(String(b.value).toLowerCase());
      } else if (b.type === 'domainKeyword' && (a.type === 'domain' || a.type === 'domainSuffix')) {
        overlap = domainRuleMatches(a, b.value) || String(a.value).toLowerCase().includes(String(b.value).toLowerCase()) || String(b.value).toLowerCase().includes(String(a.value).toLowerCase());
      } else if (a.type === 'domainKeyword' && b.type === 'domainKeyword') {
        overlap = String(a.value).toLowerCase().includes(String(b.value).toLowerCase()) || String(b.value).toLowerCase().includes(String(a.value).toLowerCase());
      } else {
        overlap = suffixesOverlap(a.value, b.value);
      }
      if (overlap) {
        warnings.push(`规则可能重叠：「${A.it.name}」(${A.outbound}) 与「${B.it.name}」(${B.outbound})，${a.type}=${a.value} / ${b.type}=${b.value}`);
        count++;
      }
    }
  }
  // Same geosite/geoip/ruleset tag used by apps with different targets.
  const byTag = new Map();
  for (const it of items) {
    for (const r of it.rules || []) {
      if (r.type !== 'geosite' && r.type !== 'geoip' && r.type !== 'ruleset') continue;
      const tag = r.type === 'geosite' ? 'geosite-' + r.value : r.type === 'geoip' ? 'geoip-' + r.value : r.value;
      const ob = outboundOf.get(it.id);
      if (!tag) continue;
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag).push({ it, ob });
    }
  }
  for (const [tag, list] of byTag) {
    const targets = [...new Set(list.map((x) => x.ob))];
    if (targets.length > 1) {
      warnings.push(`规则集 ${tag} 被不同目标的 App 共用：${list.map((x) => `${x.it.name}(${x.ob})`).join('、')}`);
    }
  }
}

function buildRuleGroups(items, panel, config, plan, autoMap, policySet, errors, warnings, categoryById) {
  const byTag = new Map((config.outbounds || []).map((o) => [o.tag, o]));
  const nodeTags = new Set((config.outbounds || []).filter((o) => o.server).map((o) => o.tag));
  const groupTags = new Set((config.outbounds || []).filter((o) => ['selector', 'urltest', 'loadbalance', 'failover'].includes(o.type)).map((o) => o.tag));
  const addedRuleSets = [];
  const resolved = [];
  const outboundOf = new Map();
  const groups = [];
  const groupByOutbound = new Map();

  // Rules are ordered by tier first (explicit apps > app-library groups /
  // aggregates > auto-collected), then by numeric priority.  Keep separate
  // rule groups for each (tier, target, priority) so a later item can never be
  // promoted to the position of an earlier item that merely shares its target.
  const enabled = items.filter((it) => it.enabled !== 0 && it.enabled !== false)
    .sort((a, b) => {
      const tierDiff = itemTier(a) - itemTier(b);
      if (tierDiff) return tierDiff;
      return priorityOf(a.priority) - priorityOf(b.priority)
        || String(a.name).localeCompare(String(b.name));
    });

  const targetCtx = { policySet, groupTags, nodeTags, autoMap, categoryById };
  const resolve = (it) => resolveItemTargetOutbound(it, targetCtx);

  for (const it of enabled) {
    let outbound;
    try {
      outbound = resolve(it);
    } catch (e) {
      errors.push(`「${it.name}」: ${e.message}`);
      continue;
    }
    if (!byTag.has(outbound)) {
      errors.push(`「${it.name}」的目标 ${outbound} 不在生成的配置中`);
      continue;
    }
    const cond = normalizeItemConditions(it, config, addedRuleSets, errors, warnings);
    if (!cond.exact.size && !cond.suffix.size && !cond.keyword.size && !cond.ipCidr.size && !cond.ports.size && !cond.portRanges.size && !cond.ruleSet.size) {
      warnings.push(`「${it.name}」没有可用规则，已跳过`);
      continue;
    }
    outboundOf.set(it.id, outbound);
    resolved.push(it);
    const tier = itemTier(it);
    const priority = priorityOf(it.priority);
    const groupKey = `${tier}\u0000${outbound}\u0000${priority}`;
    if (!groupByOutbound.has(groupKey)) {
      const g = {
        outbound, class: classifyOutbound(outbound, byTag), items: [],
        tier, tierLabel: tierLabel(tier), priority,
        exact: new Set(), suffix: new Set(), keyword: new Set(),
        ipCidr: new Set(), ports: new Set(), portRanges: new Set(),
        ruleSet: new Set(), dnsRuleSet: new Set(),
      };
      groupByOutbound.set(groupKey, g);
      groups.push(g);
    }
    const g = groupByOutbound.get(groupKey);
    g.items.push(it);
    for (const k of ['exact', 'suffix', 'keyword', 'ipCidr', 'ports', 'portRanges', 'ruleSet', 'dnsRuleSet']) {
      for (const v of cond[k]) g[k].add(v);
    }
  }

  detectConflicts(resolved, outboundOf, warnings);

  const routeRules = [];
  const dnsRules = [];
  const sorted = (set) => [...set].sort();
  // TUN 模式的 OpenBox 基座用 fake-IP 承接代理域名：A 查询必须交给
  // fakeip，否则客户端拿到的是经 dns-proxy 的真实解析（1.1.1.1 直连时
  // 会超时/被污染），面板的站点测速走远端解析仍可能是绿的，但局域网
  // 浏览器无法解析 Google/OpenAI/Telegram。这里显式把代理组的 A 查询
  // 路由到基座里的 fakeip 服务器，其余查询类型仍按原来的 dns-proxy 走。
  const fakeIpServer = (config.dns?.servers || []).find((s) => s && s.type === 'fakeip');
  const fakeTag = fakeIpServer ? fakeIpServer.tag : '';
  for (const g of groups) {
    const domainConds = [];
    if (g.exact.size) domainConds.push({ kind: 'domain', obj: { domain: sorted(g.exact) } });
    if (g.suffix.size) domainConds.push({ kind: 'domain_suffix', obj: { domain_suffix: sorted(g.suffix) } });
    if (g.keyword.size) domainConds.push({ kind: 'domain_keyword', obj: { domain_keyword: sorted(g.keyword) } });
    if (g.ruleSet.size) domainConds.push({ kind: 'rule_set', obj: { rule_set: sorted(g.ruleSet) } });
    const networkConds = [];
    if (g.ipCidr.size) networkConds.push({ kind: 'ip_cidr', obj: { ip_cidr: sorted(g.ipCidr) } });
    if (g.ports.size || g.portRanges.size) {
      const obj = {};
      if (g.ports.size) obj.port = [...g.ports].sort((a, b) => a - b);
      if (g.portRanges.size) obj.port_range = sorted(g.portRanges);
      networkConds.push({ kind: 'port', obj });
    }
    const server = g.class === 'proxy' ? DNS_PROXY : DNS_DIRECT;
    for (const c of domainConds) {
      if (g.class === 'proxy') {
        routeRules.push({ invert: false, action: 'reject', ...c.obj, network: 'udp', port: [443] });
      }
      routeRules.push({ invert: false, action: 'route', ...c.obj, outbound: g.outbound });
      if (c.kind === 'rule_set') {
        const dnsTags = sorted(g.dnsRuleSet);
        if (dnsTags.length) {
          if (g.class === 'proxy' && fakeTag) {
            dnsRules.push({ invert: false, action: 'route', rule_set: dnsTags, query_type: ['A'], server: fakeTag });
          }
          dnsRules.push({ invert: false, action: 'route', rule_set: dnsTags, server });
        }
      } else {
        if (g.class === 'proxy' && fakeTag) {
          dnsRules.push({ invert: false, action: 'route', ...c.obj, query_type: ['A'], server: fakeTag });
        }
        dnsRules.push({ invert: false, action: 'route', ...c.obj, server });
      }
    }
    for (const c of networkConds) {
      routeRules.push({ invert: false, action: 'route', ...c.obj, outbound: g.outbound });
    }
  }
  return { routeRules, dnsRules, groups, resolved, outboundOf, addedRuleSets, enabled };
}

function buildDeviceRules(config, devicePolicies, policySet, autoMap, errors, warnings) {
  const byTag = new Map((config.outbounds || []).map((o) => [o.tag, o]));
  const nodeTags = new Set((config.outbounds || []).filter((o) => o.server).map((o) => o.tag));
  const groupTags = new Set((config.outbounds || [])
    .filter((o) => ['selector', 'urltest', 'loadbalance', 'failover'].includes(o.type))
    .map((o) => o.tag));
  const routeRules = [];
  const dnsRules = [];
  const resolved = [];
  const seenSources = new Map();

  for (const p of devicePolicies) {
    if (!p || p.mode === 'follow' || !Array.isArray(p.cidrs) || !p.cidrs.length) continue;
    const label = p.name || p.device_key || p.cidrs.join(',');
    for (const cidr of p.cidrs) {
      if (seenSources.has(cidr)) {
        warnings.push(`设备策略源 IP 重叠：${seenSources.get(cidr)} 与 ${label} (${cidr})`);
      } else {
        seenSources.set(cidr, label);
      }
    }
    let outbound;
    let cls = 'proxy';
    try {
      switch (p.mode) {
        case 'direct':
          outbound = '直连';
          break;
        case 'reject':
          outbound = '拒绝';
          break;
        case 'policy': {
          const tag = String(p.outbound || '').trim();
          if (!policySet.has(tag)) throw new Error(`目标策略「${tag}」不存在`);
          outbound = tag;
          break;
        }
        case 'group': {
          const tag = String(p.outbound || '').trim();
          if (!groupTags.has(tag) || !byTag.has(tag)) throw new Error(`节点组「${tag}」不存在`);
          outbound = tag;
          break;
        }
        case 'node': {
          const tag = String(p.outbound || '').trim();
          if (!nodeTags.has(tag)) throw new Error(`节点「${tag}」不存在`);
          outbound = tag;
          break;
        }
        case 'auto_all': {
          const tag = autoMap.get('all');
          if (!tag) throw new Error('没有可用节点，无法创建全部节点的自动优选组');
          outbound = tag;
          break;
        }
        case 'auto_sub': {
          const tag = autoMap.get('sub:' + (p.outbound || ''));
          if (!tag) throw new Error(`订阅 ${p.outbound || ''} 没有可用节点`);
          outbound = tag;
          break;
        }
        default:
          throw new Error(`未知设备策略模式: ${p.mode}`);
      }
      if (!byTag.has(outbound)) throw new Error(`目标 ${outbound} 不在生成的配置中`);
      cls = classifyOutbound(outbound, byTag);
    } catch (e) {
      errors.push(`设备「${label}」: ${e.message}`);
      continue;
    }
    if (cls === 'proxy') {
      routeRules.push({
        invert: false, action: 'reject', source_ip_cidr: p.cidrs, network: 'udp', port: [443],
      });
    }
    routeRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, outbound });
    dnsRules.push({
      invert: false, action: 'route', source_ip_cidr: p.cidrs,
      server: cls === 'proxy' ? DNS_PROXY : DNS_DIRECT,
    });
    resolved.push({ key: p.device_key, outbound, class: cls, sources: p.cidrs });
  }
  return { routeRules, dnsRules, resolved };
}

function buildDeviceItemRules(config, overrides, policySet, autoMap, errors, warnings, categoryById) {
  const byTag = new Map((config.outbounds || []).map((o) => [o.tag, o]));
  const nodeTags = new Set((config.outbounds || []).filter((o) => o.server).map((o) => o.tag));
  const groupTags = new Set((config.outbounds || [])
    .filter((o) => ['selector', 'urltest', 'loadbalance', 'failover'].includes(o.type))
    .map((o) => o.tag));
  const targetCtx = { policySet, groupTags, nodeTags, autoMap, categoryById };
  const routeRules = [];
  const dnsRules = [];
  const resolved = [];
  const addedRuleSets = [];
  const sorted = (set) => [...set].sort();

  for (const p of overrides) {
    const item = p.item;
    const label = p.label || `设备应用例外「${p.device_name || p.device_key} / ${item.name}」`;
    let outbound;
    try {
      const mode = p.target_mode || 'policy';
      outbound = mode === 'inherit'
        ? resolveItemTargetOutbound(item, targetCtx)
        : resolveOutboundTarget(mode, p.target_value, p.target_subscription, targetCtx);
      if (!byTag.has(outbound)) throw new Error(`目标 ${outbound} 不在生成的配置中`);
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
      continue;
    }
    const cond = normalizeItemConditions(item, config, addedRuleSets, errors, warnings);
    if (!cond.exact.size && !cond.suffix.size && !cond.keyword.size && !cond.ipCidr.size && !cond.ports.size && !cond.portRanges.size && !cond.ruleSet.size) {
      warnings.push(`${label} 没有可用规则，已跳过`);
      continue;
    }
    const cls = classifyOutbound(outbound, byTag);
    const server = cls === 'proxy' ? DNS_PROXY : DNS_DIRECT;
    const domainConds = [];
    if (cond.exact.size) domainConds.push({ kind: 'domain', obj: { domain: sorted(cond.exact) } });
    if (cond.suffix.size) domainConds.push({ kind: 'domain_suffix', obj: { domain_suffix: sorted(cond.suffix) } });
    if (cond.keyword.size) domainConds.push({ kind: 'domain_keyword', obj: { domain_keyword: sorted(cond.keyword) } });
    if (cond.ruleSet.size) domainConds.push({ kind: 'rule_set', obj: { rule_set: sorted(cond.ruleSet) } });
    const networkConds = [];
    if (cond.ipCidr.size) networkConds.push({ kind: 'ip_cidr', obj: { ip_cidr: sorted(cond.ipCidr) } });
    if (cond.ports.size || cond.portRanges.size) {
      const obj = {};
      if (cond.ports.size) obj.port = [...cond.ports].sort((a, b) => a - b);
      if (cond.portRanges.size) obj.port_range = sorted(cond.portRanges);
      networkConds.push({ kind: 'port', obj });
    }
    for (const c of domainConds) {
      if (cls === 'proxy') {
        routeRules.push({ invert: false, action: 'reject', source_ip_cidr: p.cidrs, ...c.obj, network: 'udp', port: [443] });
      }
      routeRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, ...c.obj, outbound });
      if (c.kind === 'rule_set') {
        const dnsTags = sorted(cond.dnsRuleSet);
        if (dnsTags.length) dnsRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, rule_set: dnsTags, server });
      } else {
        dnsRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, ...c.obj, server });
      }
    }
    for (const c of networkConds) {
      routeRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, ...c.obj, outbound });
    }
    resolved.push({ key: p.device_key, item_id: p.item_id, outbound, class: cls, sources: p.cidrs });
  }
  return { routeRules, dnsRules, resolved, addedRuleSets };
}

function buildDeviceGroupRules(config, overrides, policySet, autoMap, errors, warnings, categoryById) {
  const byTag = new Map((config.outbounds || []).map((o) => [o.tag, o]));
  const nodeTags = new Set((config.outbounds || []).filter((o) => o.server).map((o) => o.tag));
  const groupTags = new Set((config.outbounds || [])
    .filter((o) => ['selector', 'urltest', 'loadbalance', 'failover'].includes(o.type))
    .map((o) => o.tag));
  const targetCtx = { policySet, groupTags, nodeTags, autoMap, categoryById };
  const routeRules = [];
  const dnsRules = [];
  const resolved = [];
  const addedRuleSets = [];
  const sorted = (set) => [...set].sort();

  for (const p of overrides) {
    const label = `设备应用库组例外「${p.device_name || p.device_key} / ${p.categoryName || p.category_id}」`;
    const mode = p.target_mode || 'policy';
    if (mode === 'inherit') {
      // 沿用原策略: each app in the group keeps its own app-library target
      // (policy / node group / node / subscription auto group).  Compile them
      // as per-app device rules so mixed targets and app priority are preserved.
      const items = p.items || [];
      if (!items.length) {
        warnings.push(`${label} 没有可应用的应用库，已跳过`);
        continue;
      }
      const overrides = items.map((item) => ({
        device_key: p.device_key,
        device_name: p.device_name,
        item_id: item.id,
        item,
        cidrs: p.cidrs,
        target_mode: 'inherit',
        target_value: '',
        target_subscription: '',
        label: `设备应用库组例外（沿用原策略）「${p.device_name || p.device_key} / ${p.categoryName || p.category_id} / ${item.name}」`,
      }));
      const sub = buildDeviceItemRules(config, overrides, policySet, autoMap, errors, warnings, categoryById);
      routeRules.push(...sub.routeRules);
      dnsRules.push(...sub.dnsRules);
      resolved.push(...sub.resolved.map((r) => ({ ...r, category_id: p.category_id, inherit: true })));
      continue;
    }
    let outbound;
    try {
      outbound = resolveOutboundTarget(mode, p.target_value, p.target_subscription, targetCtx);
      if (!byTag.has(outbound)) throw new Error(`目标 ${outbound} 不在生成的配置中`);
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
      continue;
    }

    // An app-group exception is the union of the matching rules of every
    // enabled app in the selected group (and its sub-groups).
    const cond = {
      exact: new Set(), suffix: new Set(), keyword: new Set(),
      ipCidr: new Set(), ports: new Set(), portRanges: new Set(),
      ruleSet: new Set(), dnsRuleSet: new Set(),
    };
    for (const item of p.items || []) {
      const c = normalizeItemConditions(item, config, addedRuleSets, errors, warnings);
      for (const k of ['exact', 'suffix', 'keyword', 'ipCidr', 'ports', 'portRanges', 'ruleSet', 'dnsRuleSet']) {
        for (const v of c[k]) cond[k].add(v);
      }
    }
    if (!cond.exact.size && !cond.suffix.size && !cond.keyword.size && !cond.ipCidr.size
      && !cond.ports.size && !cond.portRanges.size && !cond.ruleSet.size) {
      warnings.push(`${label} 没有可用规则，已跳过`);
      continue;
    }
    const cls = classifyOutbound(outbound, byTag);
    const server = cls === 'proxy' ? DNS_PROXY : DNS_DIRECT;
    const domainConds = [];
    if (cond.exact.size) domainConds.push({ kind: 'domain', obj: { domain: sorted(cond.exact) } });
    if (cond.suffix.size) domainConds.push({ kind: 'domain_suffix', obj: { domain_suffix: sorted(cond.suffix) } });
    if (cond.keyword.size) domainConds.push({ kind: 'domain_keyword', obj: { domain_keyword: sorted(cond.keyword) } });
    if (cond.ruleSet.size) domainConds.push({ kind: 'rule_set', obj: { rule_set: sorted(cond.ruleSet) } });
    const networkConds = [];
    if (cond.ipCidr.size) networkConds.push({ kind: 'ip_cidr', obj: { ip_cidr: sorted(cond.ipCidr) } });
    if (cond.ports.size || cond.portRanges.size) {
      const obj = {};
      if (cond.ports.size) obj.port = [...cond.ports].sort((a, b) => a - b);
      if (cond.portRanges.size) obj.port_range = sorted(cond.portRanges);
      networkConds.push({ kind: 'port', obj });
    }
    for (const c of domainConds) {
      if (cls === 'proxy') {
        routeRules.push({ invert: false, action: 'reject', source_ip_cidr: p.cidrs, ...c.obj, network: 'udp', port: [443] });
      }
      routeRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, ...c.obj, outbound });
      if (c.kind === 'rule_set') {
        if (cond.dnsRuleSet.size) {
          dnsRules.push({
            invert: false, action: 'route', source_ip_cidr: p.cidrs,
            rule_set: sorted(cond.dnsRuleSet), server,
          });
        }
      } else {
        dnsRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, ...c.obj, server });
      }
    }
    for (const c of networkConds) {
      routeRules.push({ invert: false, action: 'route', source_ip_cidr: p.cidrs, ...c.obj, outbound });
    }
    resolved.push({
      key: p.device_key, category_id: p.category_id, outbound, class: cls, sources: p.cidrs,
      items: (p.items || []).map((it) => it.name || it.id),
    });
  }
  return { routeRules, dnsRules, resolved, addedRuleSets };
}

function insertRules(config, routeRules, dnsRules, policySet) {
  const routeRulesArr = config.route.rules;
  const ruleHasSet = (r, tag) => {
    if (!r) return false;
    if (Array.isArray(r.rule_set) && r.rule_set.includes(tag)) return true;
    if (Array.isArray(r.rules)) return r.rules.some((x) => ruleHasSet(x, tag));
    return false;
  };
  let routeIdx = -1;
  for (let i = 0; i < routeRulesArr.length; i++) {
    if (ruleHasSet(routeRulesArr[i], 'obnode-direct') || ruleHasSet(routeRulesArr[i], 'obnode-direct-ip')) routeIdx = i + 1;
  }
  if (routeIdx < 0) {
    const firstPolicy = routeRulesArr.findIndex((r) => r && policySet.has(r.outbound));
    if (firstPolicy >= 0) {
      const prev = routeRulesArr[firstPolicy - 1];
      routeIdx = prev && prev.action === 'reject' && prev.type === 'logical' ? firstPolicy - 1 : firstPolicy;
    }
  }
  if (routeIdx < 0) throw new Error('未找到安全的路由插入位置（缺少 obnode-direct 或策略规则）');
  config.route.rules.splice(routeIdx, 0, ...routeRules);

  const dnsArr = config.dns.rules;
  let dnsIdx = -1;
  for (let i = 0; i < dnsArr.length; i++) {
    if (ruleHasSet(dnsArr[i], 'obnode-direct') || ruleHasSet(dnsArr[i], 'obnode-direct-ip')) dnsIdx = i + 1;
  }
  if (dnsIdx < 0) {
    const firstPolicy = dnsArr.findIndex((r) => r && Array.isArray(r.rule_set) && r.rule_set.some((t) => t.startsWith('geosite-openspeedtest')));
    if (firstPolicy >= 0) dnsIdx = firstPolicy - 1;
  }
  if (dnsIdx < 0) throw new Error('未找到安全的 DNS 规则插入位置（缺少 obnode-direct）');
  config.dns.rules.splice(dnsIdx < 0 ? 0 : dnsIdx, 0, ...dnsRules);
}

function validateReferences(config, errors) {
  const outTags = new Set((config.outbounds || []).map((o) => o.tag));
  const ruleSetTags = new Set((config.route?.rule_set || []).map((r) => r.tag));
  const dnsTags = new Set((config.dns?.servers || []).map((s) => s.tag));
  const walk = (rules, label, isDns) => {
    for (const r of rules || []) {
      if (!r) continue;
      if (r.type === 'logical' && Array.isArray(r.rules)) {
        walk(r.rules, label, isDns);
        continue;
      }
      if (r.outbound && !outTags.has(r.outbound)) errors.push(`${label}: 出站 ${r.outbound} 不存在`);
      if (isDns && r.server && !dnsTags.has(r.server)) errors.push(`${label}: DNS 服务器 ${r.server} 不存在`);
      for (const rs of Array.isArray(r.rule_set) ? r.rule_set : []) {
        if (!ruleSetTags.has(rs)) errors.push(`${label}: 规则集 ${rs} 不存在`);
      }
    }
  };
  walk(config.route?.rules, 'route', false);
  walk(config.dns?.rules, 'dns', true);
}

function overlayState(config, routeRules, dnsRules, autoGroups, requiredNodeTags, ownedNodeTags, selectorDefaults, githubHosts = null) {
  return {
    routeRules,
    dnsRules,
    autoGroups: autoGroups.map((g) => ({
      tag: g.tag, outbounds: g.outbounds, url: g.url, interval: g.interval, tolerance: g.tolerance,
    })),
    autoTags: autoGroups.map((g) => g.tag),
    requiredNodeTags: [...requiredNodeTags].sort(),
    ownedNodeTags: [...ownedNodeTags].sort(),
    selectorDefaults,
    githubHosts,
  };
}

export function overlayFingerprint(state) {
  return sha(canonical({
    routeRules: state?.routeRules || [],
    dnsRules: state?.dnsRules || [],
    autoGroups: state?.autoGroups || [],
    requiredNodeTags: state?.requiredNodeTags || [],
    selectorDefaults: state?.selectorDefaults || {},
    githubHosts: state?.githubHosts || null,
  }));
}

function extractCurrentOverlay(config) {
  const gh = (config.dns?.servers || []).find((s) => s?.tag === GITHUB_HOSTS_SERVER_TAG);
  const githubDomains = gh ? Object.fromEntries(Object.entries(gh.predefined || {})
    .map(([domain, ips]) => [domain, Array.isArray(ips) ? ips[0] : ips])) : null;
  return {
    routeRules: (config.route?.rules || []).filter((r) => r && r.invert === false),
    dnsRules: (config.dns?.rules || []).filter((r) => r && r.invert === false),
    autoTags: (config.outbounds || []).map((o) => o.tag).filter((t) => String(t || '').startsWith(AUTO_PREFIX)),
    githubDomains,
  };
}

function appliedOverlayMatches(config, appliedState) {
  if (!isSupportedConfig(config)) return false;
  if (!appliedState) return true;
  const cur = extractCurrentOverlay(config);
  const curRoute = new Set(cur.routeRules.map(canonical));
  for (const r of appliedState.routeRules || []) if (!curRoute.has(canonical(r))) return false;
  const curDns = new Set(cur.dnsRules.map(canonical));
  for (const r of appliedState.dnsRules || []) if (!curDns.has(canonical(r))) return false;
  const auto = new Set(cur.autoTags);
  for (const t of appliedState.autoTags || []) if (!auto.has(t)) return false;
  const nodes = new Set((config.outbounds || []).filter((o) => o.server).map((o) => o.tag));
  for (const t of appliedState.requiredNodeTags || []) if (!nodes.has(t)) return false;
  const curGh = cur.githubDomains || null;
  const wantGh = appliedState.githubHosts?.domains || null;
  if (curGh || wantGh) {
    if (canonical(curGh) !== canonical(wantGh)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Compute the desired overlay without touching the router
// ---------------------------------------------------------------------------

export async function computeOverlay({ validate = false } = {}) {
  const errors = [];
  const warnings = [];
  const kernel = openboxKernelInfo();
  if (kernel.kernel && kernel.kernel !== 'sing-box') {
    errors.push(`当前 OpenBox 内核是 ${kernel.kernel}，安全叠加目前只支持 sing-box`);
  } else if (!kernel.kernel) {
    warnings.push('无法读取 OpenBox 当前内核版本，按 sing-box 继续');
  }
  let base;
  try {
    base = readBaseConfig();
  } catch (e) {
    return {
      ok: false, errors: [e.message], warnings, config: null, desired: null, fingerprint: '',
      appliedFingerprint: '', pending: true, drift: true,
      summary: {
        enabledItems: 0, targetGroups: 0, targetGroupsUnique: 0,
        devicePolicies: 0, deviceRules: 0,
        deviceGroupPolicies: 0, deviceGroupRules: 0,
        deviceItemPolicies: 0, deviceItemRules: 0,
        routeRules: 0, dnsRules: 0, autoGroups: 0, nodesAdded: 0,
        targetGroupsList: [], precedenceLayers: [], precedenceBands: [],
      },
      targetOptions: null,
    };
  }
  const currentSupported = isSupportedConfig(base.current);
  if (!currentSupported) {
    warnings.push('OpenBox 当前运行配置不是可用的 redirect/TUN 配置；智能分流叠加规则未生效，会使用 config.json.GOOD 作为基座重新生成。');
  }
  const config = clone(base.config); // mutated into the desired config
  let panel;
  try {
    panel = readPanelData();
  } catch (e) {
    errors.push('读取 OpenBox 数据失败: ' + e.message);
    panel = { nodes: [], subscriptions: [], selections: {}, profile: {} };
  }
  const nodeData = buildNodeData(panel, warnings);
  const policySet = new Set(policyNamesFrom(panel, config, warnings));
  const appliedState = (() => {
    try { return JSON.parse(getSetting(STATE_KEY, 'null')); } catch { return null; }
  })();

  stripOverlay(config);

  // Defense in depth for the redirect self-connect problem.  The route guard
  // must sit before the panel's ip_is_private -> 直连 rule; otherwise a
  // connection destined to 127.0.0.1:<redirect port> is routed straight back
  // into the same redirect inbound and never reaches later rules.  TUN configs
  // have no redirect inbound, so no rule is added there.
  const redirectPorts = [...new Set((config.inbounds || [])
    .filter((ib) => ib && ib.type === 'redirect' && Number.isInteger(Number(ib.listen_port)))
    .map((ib) => Number(ib.listen_port))
    .filter((p) => p > 0))];
  const loopbackRedirectGuard = redirectPorts.length
    ? { invert: false, action: 'reject', ip_cidr: ['127.0.0.1/32', '::1/128'], port: redirectPorts }
    : null;

  const enabledItemsAll = listItems().filter((it) => it.enabled !== 0 && it.enabled !== false);
  const enabledItemById = new Map(enabledItemsAll.map((it) => [it.id, it]));
  const plan = planAutoGroups(config, nodeData);
  const devicePolicies = [];
  for (const p of listDevicePolicies()) {
    if (p.mode === 'follow') continue;
    const cidrs = (p.sources || []).map(sourceCidr).filter(Boolean);
    if (!cidrs.length) {
      warnings.push(`设备策略「${p.name || p.device_key}」没有有效源 IP，未生成规则`);
      continue;
    }
    devicePolicies.push({ ...p, cidrs });
  }
  const deviceItemPolicies = [];
  for (const p of listDeviceItemPolicies()) {
    if (p.enabled === 0 || p.enabled === false) continue;
    const item = enabledItemById.get(p.item_id);
    if (!item) {
      warnings.push(`设备应用例外「${p.device_name || p.device_key}」引用的应用不存在或未启用，已跳过`);
      continue;
    }
    const cidrs = (p.sources || []).map(sourceCidr).filter(Boolean);
    if (!cidrs.length) {
      warnings.push(`设备应用例外「${p.device_name || p.device_key} / ${item.name}」没有有效源 IP，未生成规则`);
      continue;
    }
    deviceItemPolicies.push({ ...p, cidrs, item });
  }
  // A device's app-level exceptions inherit the same effective order as the
  // app library (tier, then numeric priority, then name), not their DB ids.
  deviceItemPolicies.sort((a, b) => {
    const tierDiff = itemTier(a.item) - itemTier(b.item);
    if (tierDiff) return tierDiff;
    return priorityOf(a.item.priority) - priorityOf(b.item.priority)
      || String(a.item.name).localeCompare(String(b.item.name))
      || String(a.item_id).localeCompare(String(b.item_id));
  });

  // Second device layer: app-library groups.  A selected group covers every
  // enabled app in that group and in its sub-groups.  A more specific
  // sub-group wins when both parent and child are selected, and an explicit
  // app-level device exception (third layer) always wins over its group.
  const allCategories = listCategories();
  const categoryById = new Map(allCategories.map((c) => [c.id, c]));
  const childrenByParent = new Map();
  for (const c of allCategories) {
    if (!c.parent_id) continue;
    if (!childrenByParent.has(c.parent_id)) childrenByParent.set(c.parent_id, []);
    childrenByParent.get(c.parent_id).push(c.id);
  }
  const expandCategoryIds = (rootId) => {
    const out = [];
    const seen = new Set();
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const c = categoryById.get(id);
      if (!c || c.virtual_kind) continue;
      out.push(id);
      for (const child of childrenByParent.get(id) || []) stack.push(child);
    }
    return out;
  };
  const categoryDepth = (id) => {
    let depth = 0;
    let cur = categoryById.get(id);
    const seen = new Set();
    while (cur && cur.parent_id && !seen.has(cur.id)) {
      seen.add(cur.id);
      depth += 1;
      cur = categoryById.get(cur.parent_id);
    }
    return depth;
  };
  const enabledItemsByCategory = new Map();
  for (const it of enabledItemsAll) {
    const cid = it.category_id || '';
    if (!enabledItemsByCategory.has(cid)) enabledItemsByCategory.set(cid, []);
    enabledItemsByCategory.get(cid).push(it);
  }
  const deviceGroupPolicies = [];
  for (const p of listDeviceGroupPolicies()) {
    if (p.enabled === 0 || p.enabled === false) continue;
    const category = categoryById.get(p.category_id);
    if (!category || category.virtual_kind) {
      warnings.push(`设备应用库组例外「${p.device_name || p.device_key}」引用的分组不存在或不可用，已跳过`);
      continue;
    }
    const cidrs = (p.sources || []).map(sourceCidr).filter(Boolean);
    if (!cidrs.length) {
      warnings.push(`设备应用库组例外「${p.device_name || p.device_key} / ${category.name}」没有有效源 IP，未生成规则`);
      continue;
    }
    deviceGroupPolicies.push({ ...p, cidrs, categoryName: category.name, items: [] });
  }
  const itemExceptionKeys = new Set(deviceItemPolicies.map((p) => p.device_key + '\u0000' + p.item_id));
  const bestGroupByItem = new Map();
  for (const gp of deviceGroupPolicies) {
    const depth = categoryDepth(gp.category_id);
    for (const categoryId of expandCategoryIds(gp.category_id)) {
      for (const item of enabledItemsByCategory.get(categoryId) || []) {
        const key = gp.device_key + '\u0000' + item.id;
        if (itemExceptionKeys.has(key)) continue;
        const best = bestGroupByItem.get(key);
        if (!best || depth > best.depth
          || (depth === best.depth && String(gp.category_id) < String(best.gp.category_id))) {
          bestGroupByItem.set(key, { gp, depth, item });
        }
      }
    }
  }
  for (const { gp, item } of bestGroupByItem.values()) gp.items.push(item);
  for (const gp of deviceGroupPolicies) {
    gp.items.sort((a, b) => {
      const tierDiff = itemTier(a) - itemTier(b);
      if (tierDiff) return tierDiff;
      return priorityOf(a.priority) - priorityOf(b.priority)
        || String(a.name).localeCompare(String(b.name))
        || String(a.id).localeCompare(String(b.id));
    });
  }

  const needed = new Set();
  for (const it of enabledItemsAll) {
    const spec = effectiveItemTargetSpec(it, categoryById);
    if (!spec) continue;
    if (spec.target_mode === 'auto_all') needed.add('all');
    else if (spec.target_mode === 'auto_sub') needed.add('sub:' + (spec.target_subscription || ''));
  }
  // If the panel currently selected one of our auto groups, keep it alive.
  const potentialTags = new Map([[plan.allTag, 'all']]);
  for (const s of plan.subs) potentialTags.set(s.tag, 'sub:' + s.id);
  for (const selection of Object.values(panel.selections || {})) {
    if (potentialTags.has(selection)) needed.add(potentialTags.get(selection));
  }
  for (const p of devicePolicies) {
    if (p.mode === 'auto_all') needed.add('all');
    else if (p.mode === 'auto_sub') needed.add('sub:' + (p.outbound || ''));
  }
  for (const p of deviceItemPolicies) {
    if (p.target_mode === 'auto_all') needed.add('all');
    else if (p.target_mode === 'auto_sub') needed.add('sub:' + (p.target_subscription || ''));
  }
  for (const p of deviceGroupPolicies) {
    if (p.target_mode === 'auto_all') needed.add('all');
    else if (p.target_mode === 'auto_sub') needed.add('sub:' + (p.target_subscription || ''));
  }

  const requiredNodes = new Set();
  for (const it of enabledItemsAll) {
    const spec = effectiveItemTargetSpec(it, categoryById);
    if (spec?.target_mode === 'node' && spec.target_value) requiredNodes.add(String(spec.target_value).trim());
  }
  for (const p of devicePolicies) {
    if (p.mode === 'node' && p.outbound) requiredNodes.add(String(p.outbound).trim());
  }
  for (const p of deviceItemPolicies) {
    if (p.target_mode === 'node' && p.target_value) requiredNodes.add(String(p.target_value).trim());
  }
  for (const p of deviceGroupPolicies) {
    if (p.target_mode === 'node' && p.target_value) requiredNodes.add(String(p.target_value).trim());
  }
  if (needed.has('all')) for (const n of nodeData.allNodes) requiredNodes.add(n.tag);
  for (const s of nodeData.subs) {
    if (needed.has('sub:' + s.id)) for (const n of s.nodes) requiredNodes.add(n.tag);
  }
  const nodeInfo = addRequiredNodes(config, nodeData, requiredNodes, appliedState?.ownedNodeTags || [], warnings);
  const auto = createAutoGroups(config, plan, needed, policySet);
  const selectorDefaults = syncSelections(config, panel.selections);

  const allItems = listItems();
  const forcedItems = allItems.filter((it) => (it.enabled !== 0 && it.enabled !== false) && (it.force_global === 1 || it.force_global === true));
  const forcedIds = new Set(forcedItems.map((it) => it.id));
  const normalItems = forcedItems.length ? allItems.filter((it) => !forcedIds.has(it.id)) : allItems;
  const forcedCompiled = forcedItems.length
    ? buildRuleGroups(forcedItems, panel, config, plan, auto.autoMap, policySet, errors, warnings, categoryById)
    : null;
  const compiled = buildRuleGroups(normalItems, panel, config, plan, auto.autoMap, policySet, errors, warnings, categoryById);
  // buildRuleGroups resolves against autoMap; for targets that are auto groups
  // which were not needed we would already have pushed an error above.
  const deviceCompiled = buildDeviceRules(config, devicePolicies, policySet, auto.autoMap, errors, warnings);
  const deviceItemCompiled = buildDeviceItemRules(config, deviceItemPolicies, policySet, auto.autoMap, errors, warnings, categoryById);
  const deviceGroupCompiled = buildDeviceGroupRules(config, deviceGroupPolicies, policySet, auto.autoMap, errors, warnings, categoryById);
  const routeRules = [
    ...(forcedCompiled?.routeRules || []),
    ...deviceItemCompiled.routeRules,
    ...deviceGroupCompiled.routeRules,
    ...deviceCompiled.routeRules,
    ...compiled.routeRules,
  ];
  const dnsRules = [
    ...(forcedCompiled?.dnsRules || []),
    ...deviceItemCompiled.dnsRules,
    ...deviceGroupCompiled.dnsRules,
    ...deviceCompiled.dnsRules,
    ...compiled.dnsRules,
  ];

  // GitHub fallback: all terminals' GitHub domains are resolved from the
  // selected current hosts/IP scheme and routed directly.  Effective order:
  // forced globals > device app exceptions > device app-group exceptions >
  // this GitHub fallback > device base policy > app-library rules.  Explicit
  // per-device exceptions can therefore override it, while the generic device
  // base policy does not break the GitHub acceleration DNS mapping.
  // The hosts DNS server is part of the overlay so it is removed/rebuilt with
  // stripOverlay(), and its selected IP map is included in the overlay
  // fingerprint so changing a scheme is detectable.
  let githubHostsForState = null;
  const githubEnabled = getSetting('github_accel_enabled', '0') === '1';
  const githubHosts = (() => {
    try { return JSON.parse(getSetting('github_accel_hosts', 'null') || 'null'); } catch { return null; }
  })();
  if (githubEnabled && githubHosts && githubHosts.domains && Object.keys(githubHosts.domains).length) {
    const domains = githubHosts.domains;
    const suffixes = [...GITHUB_DNS_SUFFIXES];
    const exact = Object.keys(domains)
      .filter((d) => !suffixes.some((s) => d === s || d.endsWith('.' + s)))
      .sort();
    const routeRulesGh = [];
    if (exact.length) routeRulesGh.push({ invert: false, action: 'route', domain: exact, outbound: '直连' });
    routeRulesGh.push({ invert: false, action: 'route', domain_suffix: suffixes, outbound: '直连' });
    const githubRouteIndex = (forcedCompiled?.routeRules?.length || 0)
      + deviceItemCompiled.routeRules.length + deviceGroupCompiled.routeRules.length;
    const githubDnsIndex = (forcedCompiled?.dnsRules?.length || 0)
      + deviceItemCompiled.dnsRules.length + deviceGroupCompiled.dnsRules.length;
    routeRules.splice(githubRouteIndex, 0, ...routeRulesGh);
    dnsRules.splice(
      githubDnsIndex, 0,
      { invert: false, action: 'route', domain: Object.keys(domains).sort(), server: GITHUB_HOSTS_SERVER_TAG },
      { invert: false, action: 'route', domain_suffix: suffixes, server: DNS_DIRECT },
    );
    const predefined = {};
    for (const [domain, ip] of Object.entries(domains)) predefined[domain] = Array.isArray(ip) ? ip : [ip];
    if (Array.isArray(config.dns?.servers)) {
      config.dns.servers.push({ type: 'hosts', tag: GITHUB_HOSTS_SERVER_TAG, predefined });
    }
    githubHostsForState = { domains, routeDomains: { suffixes, exact } };
  }

  try {
    insertRules(config, routeRules, dnsRules, policySet);
  } catch (e) {
    errors.push(e.message);
  }
  if (loopbackRedirectGuard) {
    const rules = config.route.rules;
    const privateIdx = rules.findIndex((r) => r && r.ip_is_private === true);
    rules.splice(privateIdx >= 0 ? privateIdx : 0, 0, loopbackRedirectGuard);
  }
  config.route.rules = (config.route.rules || []).filter(Boolean);

  validateReferences(config, errors);

  const trackedRouteRules = loopbackRedirectGuard ? [loopbackRedirectGuard, ...routeRules] : routeRules;
  const state = overlayState(config, trackedRouteRules, dnsRules, auto.created, requiredNodes, nodeInfo.ownedNodeTags, selectorDefaults, githubHostsForState);
  const fingerprint = overlayFingerprint(state);
  const appliedFingerprint = getSetting(APPLIED_HASH_KEY, '');
  // If the current config is unusable, the GOOD baseline is used and the live
  // overlay cannot be considered applied until a successful deploy.
  const pending = fingerprint !== appliedFingerprint || !currentSupported;
  const drift = Boolean(appliedState) && !appliedOverlayMatches(base.config, appliedState);
  let validation = null;
  if (validate) {
    validation = await validateConfig(config);
    if (!validation.ok) errors.push('sing-box 配置校验失败: ' + validation.message);
  }

  const outTags = new Set((config.outbounds || []).map((o) => o.tag));
  const policyOptions = [...policySet].map((name) => {
    const o = (config.outbounds || []).find((x) => x.tag === name);
    return { name, default: o?.default || '', class: classifyOutbound(name, new Map((config.outbounds || []).map((x) => [x.tag, x]))), rulesets: (panel.profile?.routing?.policies || []).find((p) => p.name === name)?.rulesets || [] };
  });
  const builtin = ['直连', '拒绝'];
  const groupOptions = (config.outbounds || []).filter((o) => ['selector', 'urltest', 'loadbalance', 'failover'].includes(o.type))
    .filter((o) => !policySet.has(o.tag) && !String(o.tag || '').startsWith(AUTO_PREFIX))
    .map((o) => ({ name: o.tag, type: o.type, selected: o.default || '', members: (o.outbounds || []).length }));
  const nodesBySub = nodeData.subs.map((s) => ({
    id: s.id, name: s.name,
    nodes: s.nodes.map((n) => ({ tag: n.tag, region: n.region })),
  }));
  const allNodes = nodeData.allNodes.map((n) => ({ tag: n.tag, region: n.region, subscription: nodeData.subs.find((s) => s.id === n.subscriptionId)?.name || n.subscription || '' }));
  const ruleSetTags = (config.route?.rule_set || []).map((r) => r.tag).filter(Boolean).sort();
  const targetOptions = {
    builtins: builtin,
    policies: policyOptions,
    groups: groupOptions,
    auto: {
      all: { tag: plan.allTag, name: '全部节点', nodeCount: nodeData.allNodes.length },
      subs: plan.subs.map((s) => ({ id: s.id, name: s.name, tag: s.tag, nodeCount: s.nodes.length })),
    },
    nodes: allNodes,
    nodesBySub,
    ruleSets: {
      geosite: ruleSetTags.filter((x) => x.startsWith('geosite-')).map((x) => x.slice('geosite-'.length)),
      geoip: ruleSetTags.filter((x) => x.startsWith('geoip-')).map((x) => x.slice('geoip-'.length)),
    },
  };
  // Keep the effective rule-segment order.  Do NOT merge by outbound here:
  // items with the same target but different tiers/priorities are emitted as
  // separate segments and must be shown in exactly the order that applies.
  const summaryGroups = [
    ...(forcedCompiled?.groups || []),
    ...compiled.groups,
  ];
  const targetGroupSummary = summaryGroups.map((g) => ({
    outbound: g.outbound, class: g.class, items: g.items.length,
    tier: g.tier, tierLabel: g.tierLabel, priority: g.priority,
    itemNames: g.items.slice(0, 6).map((it) => it.name),
    conditions: {
      domain: g.exact.size, suffix: g.suffix.size, keyword: g.keyword.size,
      ruleSet: g.ruleSet.size, ip: g.ipCidr.size, port: g.ports.size + g.portRanges.size,
    },
  }));
  const tierCounts = [0, 0, 0, 0];
  for (const it of enabledItemsAll) tierCounts[itemTier(it)] += 1;
  const precedenceLayers = [
    { key: 'global-force', label: '全局强制条目', count: forcedItems.length, description: '应用库中勾选“所有设备强制”的条目' },
    { key: 'device-item', label: '设备应用库例外', count: deviceItemPolicies.length, description: '可选：每台设备第三层' },
    { key: 'device-group', label: '设备应用库组例外', count: deviceGroupPolicies.length, description: '可选：每台设备第二层' },
    { key: 'github', label: 'GitHub 专用兜底', count: githubHostsForState ? 1 : 0, description: '全局直连加速（如启用）' },
    { key: 'device-base', label: '设备基础策略', count: devicePolicies.length, description: '每台设备第一层' },
    { key: 'library-app', label: '应用库显式应用', count: tierCounts[1], description: '同层 priority 数值越小越先' },
    { key: 'library-ranking', label: '应用库组/聚合规则', count: tierCounts[2], description: '同层 priority 数值越小越先' },
    { key: 'auto-collect', label: '自动归集', count: tierCounts[3], description: '始终最低' },
  ];
  const makeBand = (key, label, description, keys) => {
    const sublayers = keys.map((k) => precedenceLayers.find((l) => l.key === k)).filter(Boolean);
    return {
      key, label, description, sublayers,
      count: sublayers.reduce((n, l) => n + (Number(l.count) || 0), 0),
    };
  };
  const precedenceBands = [
    makeBand('override', '覆盖层', '全局强制 > 设备应用例外 > 设备应用库组例外（设备二、三层可选）',
      ['global-force', 'device-item', 'device-group']),
    makeBand('base', '基础层', 'GitHub 专用兜底 > 设备基础策略',
      ['github', 'device-base']),
    makeBand('library', '应用库层', '显式应用 > 应用库组 / 聚合规则 > 自动归集',
      ['library-app', 'library-ranking', 'auto-collect']),
  ];
  const ok = errors.length === 0;
  return {
    ok,
    errors,
    warnings,
    baseSource: base.source,
    config,
    desired: state,
    fingerprint,
    appliedFingerprint,
    pending,
    drift,
    validation,
    summary: {
      enabledItems: compiled.enabled.length + (forcedCompiled?.enabled.length || 0),
      targetGroups: summaryGroups.length,
      targetGroupsUnique: new Set(summaryGroups.map((g) => g.outbound)).size,
      devicePolicies: devicePolicies.length,
      deviceRules: deviceCompiled.routeRules.length + deviceCompiled.dnsRules.length,
      deviceGroupPolicies: deviceGroupPolicies.length,
      deviceGroupRules: deviceGroupCompiled.routeRules.length + deviceGroupCompiled.dnsRules.length,
      deviceItemPolicies: deviceItemPolicies.length,
      deviceItemRules: deviceItemCompiled.routeRules.length + deviceItemCompiled.dnsRules.length,
      routeRules: routeRules.length,
      dnsRules: dnsRules.length,
      autoGroups: auto.created.length,
      autoTags: auto.createdTags,
      nodesAdded: nodeInfo.added.length,
      nodesAvailable: nodeData.allNodes.length,
      nodesRequired: requiredNodes.size,
      nodesOwned: nodeInfo.ownedNodeTags.length,
      nodesTotal: (config.outbounds || []).filter((o) => o.server).length,
      selectedAutoKeys: [...needed],
      targetGroupsList: targetGroupSummary,
      precedenceLayers,
      precedenceBands,
      appliedRules: (getSetting('overlay_applied_count', '0') || '0'),
    },
    targetOptions,
  };
}

async function validateConfig(config) {
  const tmp = `/tmp/splm-config-${process.pid}-${Date.now()}.json`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(config));
    const { stdout, stderr } = await execFileAsync(SINGBOX, ['check', '-c', tmp], { timeout: 25000, maxBuffer: 1024 * 1024 });
    return { ok: true, message: (stderr || stdout || 'ok').trim().slice(0, 1000) };
  } catch (e) {
    return { ok: false, message: String(e.stderr || e.stdout || e.message || e).trim().slice(0, 2000) };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Restart / health
// ---------------------------------------------------------------------------

// Check a local listener without opening a TCP connection to it.  Connecting to
// the redirect inbound (7892) is not harmless: if sing-box is also proxying
// localhost, it accepts the connection, routes it through "direct" back to
// 127.0.0.1:7892, and the mixin repeats until the process runs out of file
// descriptors.  The redirect-firewall-guard uses the same /proc listener check
// for exactly this reason.
function portListening(port) {
  const want = Number(port).toString(16).toUpperCase().padStart(4, '0');
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = 1; i < lines.length; i++) {
        const fields = lines[i].trim().split(/\s+/);
        if (fields.length < 4) continue;
        if ((fields[3] || '').toUpperCase() !== '0A') continue; // 0A = TCP_LISTEN
        const local = fields[1] || '';
        const colon = local.lastIndexOf(':');
        if (colon >= 0 && local.slice(colon + 1).toUpperCase() === want) return true;
      }
    } catch {}
  }
  return false;
}

function procRunning(pattern) {
  try {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmd.includes(pattern)) return true;
      } catch {}
    }
  } catch {}
  return false;
}

async function waitSafeWindow() {
  for (let i = 0; i < 45; i++) {
    const sec = new Date().getSeconds();
    const busy = procRunning('ob-config-guard.sh') || procRunning('ob-health.sh') || procRunning('/etc/init.d/openbox restart');
    if (!busy && sec >= 5 && sec <= 40) return;
    await _sleep(1000);
  }
}

async function runCmd(file, args, timeout = 8000) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { timeout, maxBuffer: 512 * 1024 });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (e) {
    return { ok: false, stdout: String(e.stdout || ''), stderr: String(e.stderr || ''), message: String(e.message || e) };
  }
}

async function healthCheck(expectTun = false) {
  const dnsUp = portListening(7853);
  if (!dnsUp) return { ok: false, reason: 'DNS 端口 7853 未就绪' };
  if (expectTun) {
    if (!fs.existsSync('/sys/class/net/openbox-tun')) return { ok: false, reason: 'TUN 接口 openbox-tun 未就绪' };
  } else {
    const p1 = portListening(7892);
    if (!p1) return { ok: false, reason: 'redirect 端口 7892 未就绪' };
  }
  const dns = await runCmd('/usr/bin/nslookup', ['www.baidu.com', '127.0.0.1'], 8000);
  if (!dns.ok || /198\.19\./.test(dns.stdout)) return { ok: false, reason: 'DNS 自检失败' };
  const http = await runCmd('/usr/bin/curl', ['-s', '-o', '/dev/null', '-m', '6', '-w', '%{http_code}', 'http://www.baidu.com'], 10000);
  const code = (http.stdout || '').trim();
  if (!http.ok || !['200', '204', '301', '302'].includes(code)) return { ok: false, reason: `联网自检失败 (HTTP ${code || '000'})` };
  return { ok: true, reason: 'ok' };
}

async function waitHealthy(timeoutMs = 35000, expectTun = false) {
  const until = Date.now() + timeoutMs;
  let last = { ok: false, reason: 'not started' };
  while (Date.now() < until) {
    last = await healthCheck(expectTun);
    if (last.ok) return last;
    await _sleep(1200);
  }
  return last;
}

async function restartOpenBox() {
  await waitSafeWindow();
  const r = await runCmd(INITD, ['restart'], 90000);
  return r;
}

async function ensureRedirectChain() {
  // The chain existing is not enough: if PREROUTING no longer jumps to it, LAN
  // traffic would silently bypass the redirect.  Check both the jump and the CN
  // bypass rule (the setup script rebuilds all three atomically under a lock).
  const jump = await runCmd('/usr/sbin/iptables', ['-t', 'nat', '-C', 'PREROUTING', '-i', 'br-lan', '-j', 'OPENBOX_REDIR'], 5000);
  const cn = await runCmd('/usr/sbin/iptables', ['-t', 'nat', '-C', 'PREROUTING', '-i', 'br-lan', '-m', 'set', '--match-set', 'openbox_cn', 'dst', '-j', 'RETURN'], 5000);
  if (!jump.ok || !cn.ok) {
    const r = await runCmd('/etc/openbox-redirect-setup.sh', [], 15000);
    return r.ok;
  }
  return true;
}

async function ensureFirewallMode(expectTun) {
  if (expectTun) {
    // TUN 模式必须没有 OPENBOX_REDIR 跳转。调用同一个守护做一次同步，
    // 即使守护服务本身没跑，也不会把 LAN TCP 转进无人监听的 7892。
    const r = await runCmd('/usr/sbin/redirect-firewall-guard.sh', ['--once'], 10000);
    return r.ok;
  }
  return ensureRedirectChain();
}

function configHasDesiredOverlay(config, desired) {
  if (!isSupportedConfig(config)) return false;
  const cur = extractCurrentOverlay(config);
  const curRoute = new Set(cur.routeRules.map(canonical));
  for (const r of desired.routeRules || []) if (!curRoute.has(canonical(r))) return false;
  const curDns = new Set(cur.dnsRules.map(canonical));
  for (const r of desired.dnsRules || []) if (!curDns.has(canonical(r))) return false;
  const tags = new Set((config.outbounds || []).map((o) => o.tag));
  for (const tag of desired.autoTags || []) if (!tags.has(tag)) return false;
  const nodeTags = new Set((config.outbounds || []).filter((o) => o.server).map((o) => o.tag));
  for (const tag of desired.requiredNodeTags || []) if (!nodeTags.has(tag)) return false;
  return true;
}

function writeConfigFiles(config) {
  writeJsonAtomic(CONFIG_FILE, config);
  // Keep the panel's staging copy consistent with the running config.  The
  // guard's rollback also copies GOOD into this file.
  try { writeJsonAtomic(CANDIDATE_FILE, config); } catch {}
}

// ---------------------------------------------------------------------------
// Apply / rollback
// ---------------------------------------------------------------------------

async function doApply({ force = false, reason = 'manual' } = {}) {
  const computed = await computeOverlay({ validate: true });
  if (!computed.ok) {
    const e = new Error('无法应用：' + computed.errors.join('；'));
    e.code = 'VALIDATION';
    e.details = computed.errors;
    throw e;
  }
  if (!computed.pending && !computed.drift && !force) {
    return { ok: true, noop: true, message: '没有需要应用的更改', pending: false, drift: false, summary: computed.summary };
  }
  let prevCurrent = readJsonFile(CONFIG_FILE);
  const prevGood = readJsonFile(GOOD_FILE);
  const prevAppliedState = (() => { try { return JSON.parse(getSetting(STATE_KEY, 'null')); } catch { return null; } })();
  const restoreConfig = isSupportedConfig(prevCurrent) ? prevCurrent : (isSupportedConfig(prevGood) ? prevGood : null);
  if (!restoreConfig) throw new Error('没有可回滚的有效 redirect/TUN 配置');
  const desiredTun = isTunConfig(computed.config);
  const restoreTun = isTunConfig(restoreConfig);
  const snapshot = {
    reason,
    config: clone(restoreConfig),
    good: prevGood ? clone(prevGood) : clone(restoreConfig),
    overlay: prevAppliedState,
    profile: null, groups: null, custom: null, clientRoutes: null, state: null,
  };
  const snapId = saveSnapshot(snapshot);
  audit('overlay-apply-start', `snapshot=${snapId} rules=${computed.summary.routeRules} dns=${computed.summary.dnsRules} auto=${computed.summary.autoGroups} nodes+${computed.summary.nodesAdded}`);

  let attempt = 0;
  let lastHealth = { ok: false, reason: 'not started' };
  let restarted = false;
  try {
    while (attempt < 3) {
      attempt++;
      writeConfigFiles(computed.config);
      const rr = await restartOpenBox();
      restarted = true;
      await ensureFirewallMode(desiredTun);
      lastHealth = await waitHealthy(35000, desiredTun);
      const after = readJsonFile(CONFIG_FILE);
      const stillOurs = configHasDesiredOverlay(after, computed.desired);
      if (!lastHealth.ok) {
        audit('overlay-health-failed', `attempt=${attempt} ${lastHealth.reason}`);
        break;
      }
      if (!stillOurs) {
        // The guard or another actor replaced the config during the restart.
        // Retry once or twice; GOOD has not been updated yet.
        audit('overlay-overwritten', `attempt=${attempt} retrying`);
        await _sleep(1500);
        continue;
      }
      // Success: now make GOOD the new safe baseline so the guard's rollback
      // keeps our overlay.
      writeJsonAtomic(GOOD_FILE, computed.config);
      try { writeJsonAtomic(CANDIDATE_FILE, computed.config); } catch {}
      setSetting(STATE_KEY, JSON.stringify(computed.desired));
      setSetting(APPLIED_HASH_KEY, computed.fingerprint);
      setSetting('overlay_applied_at', new Date().toISOString());
      setSetting('overlay_applied_count', String(computed.summary.routeRules + computed.summary.dnsRules + computed.summary.autoGroups));
      setSetting(LAST_SNAPSHOT_KEY, String(snapId));
      setSetting('overlay_last_apply_snapshot', String(snapId));
      audit('overlay-applied', `snapshot=${snapId} attempt=${attempt} rules=${computed.summary.routeRules} dns=${computed.summary.dnsRules} auto=${computed.summary.autoGroups} nodes=${computed.summary.nodesTotal}`);
      return {
        ok: true, noop: false, snapshotId: snapId, attempts: attempt,
        summary: computed.summary, warnings: computed.warnings,
        restartOutput: (rr.stderr || rr.stdout || '').slice(0, 1500),
        validation: computed.validation, health: lastHealth,
        baseSource: computed.baseSource,
      };
    }
    // Failure: restore the previous valid config and GOOD.
    audit('overlay-apply-failed', `attempts=${attempt} ${lastHealth.reason}`);
    writeConfigFiles(restoreConfig);
    writeJsonAtomic(GOOD_FILE, snapshot.good);
    await restartOpenBox();
    await ensureFirewallMode(restoreTun);
    const restoredHealth = await waitHealthy(25000, restoreTun);
    audit('overlay-apply-restored', `health=${restoredHealth.ok} reason=${restoredHealth.reason}`);
    const e = new Error(`新配置未通过自检（${lastHealth.reason}），已恢复上一个可用配置`);
    e.code = 'HEALTH';
    throw e;
  } catch (e) {
    if (e.code === 'HEALTH') throw e;
    // Unexpected error while applying: best-effort restore.
    try {
      writeConfigFiles(restoreConfig);
      writeJsonAtomic(GOOD_FILE, snapshot.good);
      await restartOpenBox();
      await ensureFirewallMode(restoreTun);
      await waitHealthy(25000, restoreTun);
      audit('overlay-apply-restored', 'unexpected-error');
    } catch (re) {
      audit('overlay-restore-failed', re.message);
    }
    throw e;
  }
}

export async function applyOverlay(opts = {}) {
  _applyChain = _applyChain.catch(() => {}).then(() => doApply(opts));
  return _applyChain;
}

async function doRollback(snapshotId = null) {
  let snap;
  if (snapshotId) {
    snap = getSnapshot(snapshotId);
  } else {
    const id = getSetting(LAST_SNAPSHOT_KEY, '');
    if (id) snap = getSnapshot(Number(id));
    if (!snap) {
      const latest = latestSnapshots(20).find((s) => s.has_config);
      if (latest) snap = getSnapshot(latest.id);
    }
  }
  if (!snap || !snap.config) throw new Error('没有带配置快照的可回滚版本');
  if (!isSupportedConfig(snap.config)) throw new Error('目标快照不是可用的 redirect/TUN 配置，拒绝回滚');
  // Keep an undo point for the current config.
  const curConfig = readJsonFile(CONFIG_FILE);
  const curGood = readJsonFile(GOOD_FILE);
  const curOverlay = (() => { try { return JSON.parse(getSetting(STATE_KEY, 'null')); } catch { return null; } })();
  if (isSupportedConfig(curConfig)) {
    saveSnapshot({ reason: 'undo-rollback', config: clone(curConfig), good: curGood ? clone(curGood) : null, overlay: curOverlay });
  }
  audit('overlay-rollback-start', `snapshot=${snap.id}`);
  writeConfigFiles(snap.config);
  if (snap.good && isSupportedConfig(snap.good)) writeJsonAtomic(GOOD_FILE, snap.good);
  else writeJsonAtomic(GOOD_FILE, snap.config);
  const rr2 = await restartOpenBox();
  const snapTun = isTunConfig(snap.config);
  await ensureFirewallMode(snapTun);
  const health = await waitHealthy(30000, snapTun);
  if (!health.ok) {
    audit('overlay-rollback-health-failed', health.reason);
    throw new Error(`回滚后自检失败: ${health.reason}`);
  }
  if (snap.overlay) {
    setSetting(STATE_KEY, JSON.stringify(snap.overlay));
    setSetting(APPLIED_HASH_KEY, overlayFingerprint(snap.overlay));
  } else {
    setSetting(STATE_KEY, 'null');
    setSetting(APPLIED_HASH_KEY, '');
  }
  setSetting('overlay_applied_at', new Date().toISOString());
  setSetting('overlay_applied_count', '');
  audit('overlay-rollback', `snapshot=${snap.id}`);
  return {
    ok: true, snapshotId: snap.id, health,
    restartOutput: (rr2.stderr || rr2.stdout || '').slice(0, 1500),
  };
}

export async function rollbackOverlay(snapshotId = null) {
  _applyChain = _applyChain.catch(() => {}).then(() => doRollback(snapshotId));
  return _applyChain;
}

export async function overlayStatus() {
  try {
    const c = await computeOverlay({ validate: false });
    return {
      ok: c.ok, errors: c.errors, warnings: c.warnings, pending: c.pending, drift: c.drift,
      fingerprint: c.fingerprint, appliedFingerprint: c.appliedFingerprint,
      summary: c.summary, baseSource: c.baseSource,
      targetOptions: c.targetOptions,
    };
  } catch (e) {
    return { ok: false, errors: [e.message], warnings: [], pending: true, drift: true, summary: null, targetOptions: null };
  }
}

export function listConfigSnapshots(limit = 30) {
  return latestSnapshots(limit).filter((s) => s.has_config);
}
