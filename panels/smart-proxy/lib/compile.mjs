import crypto from 'node:crypto';
import {
  listItems, listDevicePolicies, getSetting, setSetting, saveSnapshot, getSnapshot,
  latestSnapshots, audit,
} from './db.mjs';
import { openbox } from './openbox.mjs';

export const OWN_PREFIX = 'splm-';
export const AUTO_PREFIX = 'splm-auto-';
export const DIRECT = '直连';
export const REJECT = '拒绝';

let _applyChain = Promise.resolve();

function priorityOf(value) {
  if (value === null || value === undefined || value === '') return 100;
  const n = Number(value);
  return Number.isFinite(n) ? n : 100;
}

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

function normalizeOutbound(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (/^(direct|直连)$/i.test(s)) return DIRECT;
  if (/^(reject|block|拒绝)$/i.test(s)) return REJECT;
  return s;
}

function ownTabs(custom) {
  return (custom?.tabs || []).filter((t) => String(t.id || '').startsWith(OWN_PREFIX));
}
function ownRules(custom) {
  return (custom?.rules || []).filter((r) => String(r.tabId || '').startsWith(OWN_PREFIX));
}
function ownRoutes(routes) {
  return (routes || []).filter((r) => String(r.id || '').startsWith(OWN_PREFIX));
}
function ownAutoGroups(groups) {
  return (groups || []).filter((g) => String(g.id || '').startsWith(AUTO_PREFIX));
}

function projectRule(r) {
  return { type: r.type, value: r.value, outbound: r.outbound, tabId: r.tabId };
}
function projectTab(t) {
  return { id: t.id, outbound: t.outbound };
}
function projectRoute(r) {
  return {
    id: r.id, enabled: r.enabled !== false, name: r.name || '', match: r.match || 'ip',
    sources: r.sources || [], macs: r.macs || [], outbound: r.outbound || '',
    admit: r.admit === true, bypass: r.bypass === true,
  };
}
function projectGroup(g) {
  return {
    id: g.id, name: g.name, type: g.type, mode: g.mode, enabled: g.enabled !== false,
    members: g.members || [], interval: g.interval || '', tolerance: g.tolerance,
    idleTimeout: g.idleTimeout || '', testUrl: g.testUrl || '', expectedStatus: g.expectedStatus || '',
  };
}

export function ownedSnapshot({ custom, clientRoutes, groups }) {
  return {
    custom: {
      tabs: ownTabs(custom).map(projectTab),
      rules: ownRules(custom).map(projectRule),
    },
    clientRoutes: ownRoutes(clientRoutes).map(projectRoute).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    groups: ownAutoGroups(groups).map(projectGroup).sort((a, b) => String(a.id).localeCompare(String(b.id))),
  };
}

export function ownedHash(state) {
  return sha(canonical(ownedSnapshot(state)));
}

function validateRuleType(type) {
  return ['domain', 'domainSuffix', 'domainKeyword', 'ipCidr', 'port', 'geosite', 'geoip', 'ruleset', 'ruleUrl'].includes(type);
}

function uniqueName(base, used) {
  let name = base;
  let i = 2;
  while (used.has(name)) name = `${base}-${i++}`;
  used.add(name);
  return name;
}

function buildAutoGroups(groupsResp, neededKeys) {
  const existing = groupsResp.groups || [];
  const nodes = groupsResp.availableNodes || [];
  const subscriptions = groupsResp.subscriptions || [];
  const usedNames = new Set();
  for (const g of existing) if (!String(g.id || '').startsWith(AUTO_PREFIX)) usedNames.add(g.name);
  for (const n of nodes) usedNames.add(n.name);
  const nodeBySub = new Map();
  for (const n of nodes) {
    const id = n.subscriptionId || '';
    if (!nodeBySub.has(id)) nodeBySub.set(id, []);
    nodeBySub.get(id).push(n.name);
  }
  const subName = new Map(subscriptions.map((s) => [s.id, s.name]));
  for (const n of nodes) if (n.subscriptionId && !subName.has(n.subscriptionId)) subName.set(n.subscriptionId, n.subscription || n.subscriptionId);

  const wanted = new Map();
  for (const key of neededKeys) {
    let id, name, members;
    if (key === 'all') {
      id = AUTO_PREFIX + 'all';
      name = 'SP-自动-全部';
      members = nodes.map((n) => n.name);
    } else if (key.startsWith('sub:')) {
      const subId = key.slice(4);
      members = nodeBySub.get(subId) || [];
      if (!members.length) continue;
      id = AUTO_PREFIX + 'sub-' + sha(subId).slice(0, 10);
      name = `SP-自动-${subName.get(subId) || '订阅'}`;
    } else continue;
    if (!members.length) continue;
    wanted.set(id, { id, name, members: [...new Set(members)] });
  }

  // Existing auto groups are preserved; needed ones are updated/created.
  const byId = new Map(existing.map((g) => [g.id, g]));
  const out = [...existing];
  const map = new Map();
  let changed = false;
  for (const [id, w] of wanted) {
    const prev = byId.get(id);
    let name = w.name;
    if (!prev) name = uniqueName(w.name, usedNames);
    const base = prev ? { ...prev } : {
      enabled: true, expectedStatus: '', icon: 'misc:bolt', iconScale: 0,
      id, idleTimeout: '12h', interval: '300s', keywordMode: 'or', keywords: [],
      members: w.members, mode: 'static', name, testUrl: '', tolerance: 60, type: 'urltest',
    };
    const next = {
      ...base,
      id,
      name: prev ? (prev.name || name) : name,
      type: 'urltest',
      mode: 'static',
      members: w.members,
      enabled: true,
      interval: base.interval || '300s',
      tolerance: Number.isFinite(Number(base.tolerance)) ? Number(base.tolerance) : 60,
      idleTimeout: base.idleTimeout || '12h',
      testUrl: base.testUrl || '',
      expectedStatus: base.expectedStatus || '',
    };
    if (!prev) {
      out.push(next);
      changed = true;
    } else if (canonical(projectGroup(prev)) !== canonical(projectGroup(next)) || prev.name !== next.name) {
      const idx = out.findIndex((g) => g.id === id);
      if (idx >= 0) out[idx] = next;
      changed = true;
    }
    map.set(id, { ...next, members: w.members });
  }
  return { groups: out, map, changed, wanted };
}

function resolveItemOutbound(item, autoMap) {
  const mode = item.target_mode || 'group';
  if (mode === 'direct') return DIRECT;
  if (mode === 'reject') return REJECT;
  if (mode === 'auto_all') return autoMap.get(AUTO_PREFIX + 'all')?.name || '';
  if (mode === 'auto_sub') {
    const id = AUTO_PREFIX + 'sub-' + sha(item.target_subscription || '').slice(0, 10);
    return autoMap.get(id)?.name || '';
  }
  return normalizeOutbound(item.target_value);
}

function ruleKey(type, value) {
  const norm = type.startsWith('domain') || type === 'geosite' || type === 'geoip' || type === 'ruleset'
    ? String(value).toLowerCase() : String(value);
  return type + '\u0000' + norm;
}

function isSuffixOverlap(a, b) {
  a = a.toLowerCase().replace(/^\./, '');
  b = b.toLowerCase().replace(/^\./, '');
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

function itemRuleMatchesDomain(rule, domain) {
  const d = String(domain || '').toLowerCase();
  const v = String(rule.value || '').toLowerCase().replace(/^\./, '');
  if (!d || !v) return false;
  if (rule.type === 'domain') return d === v;
  if (rule.type === 'domainSuffix') return d === v || d.endsWith('.' + v);
  if (rule.type === 'domainKeyword') return d.includes(v);
  return false;
}

function detectConflicts(items, outboundOf) {
  const warnings = [];
  const domRules = [];
  for (const it of items) {
    const ob = outboundOf.get(it.id);
    for (const r of it.rules || []) {
      if (r.type === 'domain' || r.type === 'domainSuffix' || r.type === 'domainKeyword') {
        domRules.push({ item: it, rule: r, outbound: ob });
      }
    }
  }
  let n = 0;
  for (let i = 0; i < domRules.length && n < 30; i++) {
    for (let j = i + 1; j < domRules.length && n < 30; j++) {
      const A = domRules[i], B = domRules[j];
      if (A.item.id === B.item.id || A.outbound === B.outbound) continue;
      // Different priority values are an explicit precedence choice (the
      // smart-proxy panel writes rules in priority order).  Only equal
      // priority overlaps are ambiguous conflicts worth flagging.
      if (priorityOf(A.item.priority) !== priorityOf(B.item.priority)) continue;
      const a = A.rule, b = B.rule;
      let overlap = false;
      if (a.type === 'domainKeyword' && (b.type === 'domain' || b.type === 'domainSuffix')) {
        overlap = itemRuleMatchesDomain(b, a.value) || String(b.value).toLowerCase().includes(String(a.value).toLowerCase());
      } else if (b.type === 'domainKeyword' && (a.type === 'domain' || a.type === 'domainSuffix')) {
        overlap = itemRuleMatchesDomain(a, b.value) || String(a.value).toLowerCase().includes(String(b.value).toLowerCase());
      } else if (a.type === 'domainKeyword' && b.type === 'domainKeyword') {
        overlap = String(a.value).toLowerCase().includes(String(b.value).toLowerCase()) || String(b.value).toLowerCase().includes(String(a.value).toLowerCase());
      } else {
        overlap = isSuffixOverlap(a.value, b.value);
      }
      if (overlap) {
        warnings.push({
          type: 'rule-overlap',
          message: `规则可能重叠：「${A.item.name}」(${A.outbound}) 与「${B.item.name}」(${B.outbound})，${a.type}=${a.value} / ${b.type}=${b.value}`,
          itemIds: [A.item.id, B.item.id],
        });
        n++;
      }
    }
  }
  return warnings;
}

export async function computeState() {
  const [profile, groupsResp] = await Promise.all([openbox.getProfile(), openbox.getGroups()]);
  const items = listItems();
  const devicePolicies = listDevicePolicies();
  const errors = [];
  const warnings = [];

  const enabledItems = items.filter((it) => it.enabled !== 0 && it.enabled !== false)
    .sort((a, b) => priorityOf(a.priority) - priorityOf(b.priority) || a.name.localeCompare(b.name));

  const neededAuto = new Set();
  for (const it of enabledItems) {
    if (it.target_mode === 'auto_all') neededAuto.add('all');
    else if (it.target_mode === 'auto_sub') neededAuto.add('sub:' + (it.target_subscription || ''));
  }
  const auto = buildAutoGroups(groupsResp, [...neededAuto]);
  const autoMap = auto.map;

  const universe = new Set([DIRECT, REJECT]);
  for (const g of auto.groups) universe.add(g.name);
  for (const n of (groupsResp.availableNodes || [])) universe.add(n.name);
  // Names of groups that are in the generated kernel are also valid outbounds.
  for (const g of (groupsResp.groups || [])) universe.add(g.name);

  // Resolve every item's target and collect its rules.
  const resolved = [];
  const outboundOf = new Map();
  const grouped = new Map(); // outbound -> { outbound, items: [] }
  for (const it of enabledItems) {
    const outbound = resolveItemOutbound(it, autoMap);
    if (!outbound) {
      errors.push({ type: 'missing-target', itemId: it.id, message: `「${it.name}」还没有选择代理目标` });
      continue;
    }
    if (!universe.has(outbound)) {
      errors.push({ type: 'invalid-target', itemId: it.id, message: `「${it.name}」的目标「${outbound}」当前不存在于 OpenBox` });
      continue;
    }
    outboundOf.set(it.id, outbound);
    const rules = (it.rules || []).filter((r) => validateRuleType(r.type) && String(r.value || '').trim());
    if (!rules.length) {
      warnings.push({ type: 'empty-rules', itemId: it.id, message: `「${it.name}」没有有效匹配规则，不会生成分流规则` });
      continue;
    }
    const entry = { item: it, outbound, rules };
    resolved.push(entry);
    if (!grouped.has(outbound)) grouped.set(outbound, { outbound, items: [] });
    grouped.get(outbound).items.push(entry);
  }

  // Tabs are ordered by the first (highest-priority) item that uses that outbound.
  const ourTabs = [];
  const ourRules = [];
  const seenRule = new Set();
  for (const [outbound, g] of grouped) {
    const tabId = OWN_PREFIX + 't-' + sha(outbound).slice(0, 12);
    ourTabs.push({ id: tabId, outbound });
    for (const entry of g.items) {
      for (const r of entry.rules) {
        const k = ruleKey(r.type, r.value);
        const dk = tabId + '\u0000' + k;
        if (seenRule.has(dk)) continue;
        seenRule.add(dk);
        ourRules.push({
          type: r.type,
          value: String(r.value).trim(),
          outbound,
          tabId,
          note: entry.item.name,
        });
      }
    }
  }

  const existingCustom = profile.routing?.custom;
  const otherTabs = (existingCustom?.tabs || []).filter((t) => !String(t.id || '').startsWith(OWN_PREFIX));
  const otherRules = (existingCustom?.rules || []).filter((r) => !String(r.tabId || '').startsWith(OWN_PREFIX));
  const mergedTabs = [...otherTabs, ...ourTabs];
  const mergedRules = [...otherRules, ...ourRules];
  let desiredCustom;
  if (!existingCustom && !ourRules.length) {
    desiredCustom = null;
  } else {
    const anyRule = mergedRules.length > 0;
    desiredCustom = {
      ...(existingCustom || {}),
      name: existingCustom?.name || '前置自定义分流',
      icon: existingCustom?.icon || 'misc:pin',
      iconScale: Number(existingCustom?.iconScale) || 0,
      enabled: ourRules.length > 0 ? true : Boolean(existingCustom?.enabled) && anyRule,
      tabs: mergedTabs,
      rules: mergedRules,
    };
  }

  // Client / terminal routing.
  const existingRoutes = Array.isArray(profile.clientRoutes) ? profile.clientRoutes : [];
  const otherRoutes = existingRoutes.filter((r) => !String(r.id || '').startsWith(OWN_PREFIX));
  const ourRoutes = [];
  for (const dp of devicePolicies) {
    if (!dp.device_key || dp.mode === 'follow') continue;
    const match = dp.match_type === 'ip' ? 'ip' : 'mac';
    const sources = Array.isArray(dp.sources) ? dp.sources.map(String) : [];
    const macs = Array.isArray(dp.macs) ? dp.macs.map((m) => String(m).toLowerCase().replace(/-/g, ':')) : [];
    if (match === 'mac' && !macs.length) {
      errors.push({ type: 'device-missing-mac', device: dp.device_key, message: `设备 ${dp.device_key} 未设置 MAC，无法按 MAC 分流` });
      continue;
    }
    if (match === 'ip' && !sources.length) {
      errors.push({ type: 'device-missing-ip', device: dp.device_key, message: `设备 ${dp.device_key} 未设置 IP，无法分流` });
      continue;
    }
    const route = {
      id: OWN_PREFIX + 'dev-' + sha(dp.device_key).slice(0, 12),
      enabled: true,
      name: dp.name || dp.device_key,
      match,
      sources: match === 'ip' ? sources : [],
      macs: match === 'mac' ? macs : [],
    };
    if (dp.mode === 'route') {
      const outbound = normalizeOutbound(dp.outbound);
      if (!outbound || !universe.has(outbound)) {
        errors.push({ type: 'device-invalid-target', device: dp.device_key, message: `设备 ${dp.device_key} 的目标「${outbound}」不存在于 OpenBox` });
        continue;
      }
      route.outbound = outbound;
    } else if (dp.mode === 'bypass' || dp.mode === 'direct') {
      route.outbound = '';
      route.bypass = true;
    } else if (dp.mode === 'admit') {
      route.outbound = '';
      route.admit = true;
    } else {
      errors.push({ type: 'device-invalid-mode', device: dp.device_key, message: `设备 ${dp.device_key} 的模式无效: ${dp.mode}` });
      continue;
    }
    ourRoutes.push(route);
  }
  const mergedRoutes = [...otherRoutes, ...ourRoutes];

  // Validate duplicate route ids (ours should be unique).
  const routeIds = new Set();
  for (const r of mergedRoutes) {
    const id = String(r.id || '');
    if (id && routeIds.has(id)) errors.push({ type: 'route-id-duplicate', message: `终端分流 id 重复: ${id}` });
    routeIds.add(id);
  }

  const conflicts = detectConflicts(resolved.map((r) => r.item), outboundOf);
  warnings.push(...conflicts);

  const desired = {
    custom: desiredCustom,
    clientRoutes: mergedRoutes,
    groups: auto.groups,
  };
  const desiredOwned = ownedSnapshot(desired);
  const desiredHash = sha(canonical(desiredOwned));
  const currentOwned = ownedSnapshot({
    custom: existingCustom,
    clientRoutes: existingRoutes,
    groups: groupsResp.groups || [],
  });
  const currentHash = sha(canonical(currentOwned));
  const appliedHash = getSetting('last_applied_hash', '');
  const pending = desiredHash !== appliedHash;
  const drift = Boolean(appliedHash) && currentHash !== appliedHash;
  const groupsChanged = auto.changed;

  let customChanged = false;
  {
    const cur = existingCustom ? {
      enabled: existingCustom.enabled !== false,
      tabs: (existingCustom.tabs || []).map(projectTab),
      rules: (existingCustom.rules || []).map(projectRule),
    } : null;
    const des = desiredCustom ? {
      enabled: desiredCustom.enabled !== false,
      tabs: (desiredCustom.tabs || []).map(projectTab),
      rules: (desiredCustom.rules || []).map(projectRule),
    } : null;
    customChanged = canonical(cur) !== canonical(des);
  }
  const routesChanged = canonical(existingRoutes) !== canonical(mergedRoutes);

  return {
    profile,
    groupsResp,
    items,
    devicePolicies,
    resolved,
    autoGroups: auto.map,
    desired,
    desiredOwned,
    desiredHash,
    currentOwned,
    currentHash,
    appliedHash,
    pending,
    drift,
    groupsChanged,
    customChanged,
    routesChanged,
    warnings,
    errors,
    summary: {
      enabledItems: enabledItems.length,
      generatedRules: ourRules.length,
      generatedTabs: ourTabs.length,
      deviceRoutes: ourRoutes.length,
      autoGroupsNeeded: [...neededAuto],
    },
    targetUniverse: [...universe].sort(),
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function restoreSnapshot(snapshot, reason = 'rollback') {
  const currentProfile = await openbox.getProfile();
  const currentGroups = (await openbox.getGroups()).groups || [];
  const patch = {};
  const prevCustom = snapshot.custom;
  if (prevCustom === null || prevCustom === undefined) {
    // We only remove our own rules; leave an empty disabled container behind.
    patch.routing = { custom: { name: '前置自定义分流', icon: 'misc:pin', iconScale: 0, enabled: false, tabs: [], rules: [] } };
  } else {
    patch.routing = { custom: prevCustom };
  }
  patch.clientRoutes = snapshot.clientRoutes || [];
  if (snapshot.groups) {
    const sameGroups = canonical(currentGroups) === canonical(snapshot.groups);
    if (!sameGroups) await openbox.putGroups(snapshot.groups);
  }
  const sameCustom = canonical(currentProfile.routing?.custom || null) === canonical(patch.routing.custom);
  const sameRoutes = canonical(currentProfile.clientRoutes || []) === canonical(patch.clientRoutes);
  if (!sameCustom || !sameRoutes) {
    await openbox.putProfile(patch);
  }
  audit(`restore:${reason}`, `snapshot=${snapshot.id}`);
}

export async function applyState({ reason = 'manual', snapshotId = null } = {}) {
  const task = async () => {
    const state = await computeState();
    if (state.errors.length) {
      const e = new Error('无法应用：' + state.errors.map((x) => x.message).join('；'));
      e.code = 'VALIDATION';
      e.details = state.errors;
      throw e;
    }
    const beforeProfile = state.profile;
    const beforeGroups = state.groupsResp.groups || [];
    const snapshot = {
      reason,
      profile: beforeProfile,
      groups: beforeGroups,
      custom: beforeProfile.routing?.custom ?? null,
      clientRoutes: Array.isArray(beforeProfile.clientRoutes) ? beforeProfile.clientRoutes : [],
      state: await openbox.getDeployState().catch(() => null),
    };
    const snapId = saveSnapshot(snapshot);
    let groupsTouched = false;
    let profileTouched = false;
    try {
      if (state.groupsChanged) {
        groupsTouched = true;
        await openbox.putGroups(state.desired.groups);
        await sleep(250);
      }
      const patch = {};
      if (state.customChanged) patch.routing = { custom: state.desired.custom };
      if (state.routesChanged) patch.clientRoutes = state.desired.clientRoutes;
      if (Object.keys(patch).length) {
        profileTouched = true;
        const res = await openbox.putProfile(patch);
        // Persist the kernel's reply for diagnostics.
        audit('apply', `snapshot=${snapId} applied=${canonical(res.applied).slice(0, 600)}`);
      }
      await sleep(400);
      const afterProfile = await openbox.getProfile();
      const afterGroups = (await openbox.getGroups()).groups || [];
      const deployState = await openbox.getDeployState().catch(() => null);
      const afterOwned = ownedSnapshot({
        custom: afterProfile.routing?.custom,
        clientRoutes: afterProfile.clientRoutes || [],
        groups: afterGroups,
      });
      const afterHash = sha(canonical(afterOwned));
      // On success remember the state OpenBox actually ended up with.
      setSetting('last_applied_hash', afterHash);
      setSetting('last_apply_at', new Date().toISOString());
      setSetting('last_snapshot_id', String(snapId));
      if (deployState?.badTags?.length) {
        audit('deploy-warning', JSON.stringify(deployState.badTags).slice(0, 500));
      }
      return {
        ok: true,
        snapshotId: snapId,
        before: {
          customHash: sha(canonical(ownedSnapshot({ custom: beforeProfile.routing?.custom, clientRoutes: beforeProfile.clientRoutes, groups: beforeGroups }))),
        },
        afterHash,
        groupsTouched,
        profileTouched,
        deployState,
        warnings: state.warnings,
        summary: state.summary,
        applied: patch,
      };
    } catch (e) {
      // Best-effort rollback to the snapshot taken before this apply.
      try {
        await restoreSnapshot({ ...snapshot, id: snapId }, 'failed-apply');
      } catch (re) {
        audit('rollback-failed', re.message);
      }
      audit('apply-failed', e.message);
      throw e;
    }
  };
  _applyChain = _applyChain.catch(() => {}).then(task);
  return _applyChain;
}

export async function rollbackState(snapshotId = null) {
  const task = async () => {
    let snap;
    if (snapshotId) {
      snap = getSnapshot(snapshotId);
    } else {
      const row = getSetting('last_snapshot_id', '');
      if (row) snap = getSnapshot(Number(row));
      if (!snap) {
        const latest = latestSnapshots(1)[0];
        if (latest) snap = getSnapshot(latest.id);
      }
    }
    if (!snap) throw new Error('没有可回滚的快照');
    await restoreSnapshot(snap, 'manual');
    // Pending should now reflect the (older) OpenBox state.
    const after = await computeState();
    setSetting('last_applied_hash', after.currentHash);
    setSetting('last_apply_at', new Date().toISOString());
    audit('rollback', `snapshot=${snap.id}`);
    return { ok: true, snapshotId: snap.id };
  };
  _applyChain = _applyChain.catch(() => {}).then(task);
  return _applyChain;
}
