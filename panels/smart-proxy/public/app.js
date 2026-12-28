const S = {
  tab: 'overview',
  state: null,
  catalog: null,
  discovery: null,
  discoveryLive: null,
  fallback: null,
  fallbackLoading: false,
  aiQuery: '',
  aiResult: null,
  aiError: '',
  aiLoading: false,
  aiJobId: '',
  aiForm: null,
  proxies: null,
  snapshots: null,
  audit: null,
  categoryFilter: 'all',
  subcategoryFilter: 'all',
  search: '',
  editing: null,
  editingDevice: null,
  categoryTargetEditing: null,
  renameDevice: null,
  deviceItemSearch: '',
  deviceGroupPick: [],
  deviceItemPick: [],
  deviceGroupPerItem: false,
  deviceItemPerItem: false,
  deviceGroupTargets: {},
  deviceItemTargets: {},
  lookup: null,
  access: null,
  unknownSort: { key: 'bytes', dir: 'desc' },
  deviceSort: { key: 'bytes', dir: 'desc' },
  connSort: { key: 'bytes', dir: 'desc' },
  liveSort: { key: 'start', dir: 'desc' },
  discoveryFilters: { live: '', week: '', unknown: '', devices: '' },
  connLimits: { live: 0, week: 0 },
  busy: false,
  loadingDiscovery: false,
  discoveryPolling: false,
  discoveryAuto: true,
  collectionAiPolling: false,
  bulkOpen: false,
  bulkCandidates: [],
  bulkSelected: [],
  bulkSourceLabel: '',
  bulkSearch: '',
  deleteCategoryId: null,
  loadingProxies: false,
};
try {
  if (localStorage.getItem('splm_discovery_auto') === '0') S.discoveryAuto = false;
} catch {}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const TOKEN_KEY = 'splm_token';
function getToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
function setToken(token) {
  try { if (token) sessionStorage.setItem(TOKEN_KEY, token); else sessionStorage.removeItem(TOKEN_KEY); } catch {}
}
function clearToken() { setToken(''); }
function consumeSsoHash() {
  const hash = location.hash || '';
  const m = /(?:^#|&)splm_sso=([0-9a-f]{32,128})(?:&|$)/i.exec(hash);
  if (!m) return;
  setToken(m[1].toLowerCase());
  try { history.replaceState(null, '', location.pathname + location.search); } catch {}
}

const RULE_TYPES = [
  ['domain', '精确域名'],
  ['domainSuffix', '域名后缀'],
  ['domainKeyword', '域名关键词'],
  ['ipCidr', 'IP / CIDR'],
  ['port', '端口'],
  ['geosite', 'Geosite 规则集'],
  ['geoip', 'GeoIP 规则集'],
  ['ruleset', '已有规则集'],
];
const RULE_PLACEHOLDER = {
  domain: '例如 chatgpt.com',
  domainSuffix: '例如 openai.com',
  domainKeyword: '例如 openai',
  ipCidr: '例如 1.2.3.0/24',
  port: '例如 443 或 8000-9000',
  geosite: '例如 youtube、category-ai-!cn',
  geoip: '例如 netflix、cn',
  ruleset: '规则集 tag，例如 geosite-youtube',
};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}
function timeValue(v) {
  if (!v) return 0;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : 0;
}
function fmtDuration(ms) {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 1000) return '0 秒';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 时`;
}
function isIpHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  return h.includes(':') && /^[0-9a-f:.]+$/i.test(h);
}
function ipv4Value(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}
function deviceLabel(dv) {
  return dv?.name || dv?.ip || dv?.key || '';
}
function deviceIpv4Text(dv) {
  const list = Array.isArray(dv?.ipv4s) ? dv.ipv4s : [];
  return (list.length ? list : (dv?.ip ? [dv.ip] : [])).join(', ');
}
function deviceIpv6List(dv) {
  return Array.isArray(dv?.ipv6s) ? dv.ipv6s : [];
}
function deviceIpv6Text(dv) {
  const list = deviceIpv6List(dv);
  if (!list.length) return dv?.ipv6 || '';
  return list.map((x) => x.addr + (x.derived ? '（推导）' : '')).join(', ');
}
function deviceIpv6Sort(dv) {
  return deviceIpv6List(dv).map((x) => x.addr).join(' ');
}
function devicePolicySources(device, fallback = []) {
  const set = new Set();
  for (const ip of device?.ipv4s || []) if (ip) set.add(ip);
  for (const ip of device?.ipv6Globals || []) if (ip) set.add(ip);
  if (!set.size) for (const ip of fallback || []) if (ip) set.add(ip);
  return [...set];
}
function devicePolicyKey(device) {
  return device?.policy?.device_key
    || (device?.groupPolicies || [])[0]?.device_key
    || (device?.itemPolicies || [])[0]?.device_key
    || device?.policyKey
    || device?.key
    || '';
}
function deviceExceptionCounts(device) {
  return {
    groups: (device?.groupPolicies || []).length,
    items: (device?.itemPolicies || []).length,
    total: (device?.groupPolicies || []).length + (device?.itemPolicies || []).length,
  };
}
function deviceRuleTargetDetail(policy, kind) {
  if (!policy) return '';
  if (policy.target_mode === 'inherit') {
    if (kind === 'item') {
      const item = (S.catalog?.items || []).find((it) => it.id === policy.item_id);
      return item ? `沿用该应用当前目标：${targetLabel(item)}` : '沿用原策略（应用库中找不到该应用）';
    }
    const summary = categoryTargetSummary(policy.category_id).replace(/^原策略：/, '');
    return `沿用组内各应用当前目标：${summary}`;
  }
  return `目标：${targetLabel(policy)}`;
}
function deviceRuleChip(policy, kind) {
  if (!policy) return '';
  const disabled = policy.enabled === 0 || policy.enabled === false;
  let name = policy.item_id || policy.category_id || '';
  let title = '';
  if (kind === 'group') {
    name = categoryName(policy.category_id);
    title = `应用库组「${name}」：${deviceRuleTargetDetail(policy, kind)}`;
  } else {
    const item = (S.catalog?.items || []).find((it) => it.id === policy.item_id);
    name = item?.name || policy.item_id;
    const category = item ? categoryName(item.category_id) : '';
    title = `应用「${name}」${category ? `（${category}）` : ''}：${deviceRuleTargetDetail(policy, kind)}`;
  }
  if (disabled) title += '；当前已停用';
  const target = targetLabel(policy);
  return `<span class="badge" title="${esc(title)}">${esc(name)} → ${esc(target)}${disabled ? '（已停用）' : ''}</span>`;
}
function deviceRuleChips(policies, kind) {
  if (!policies?.length) return '<span class="device-rule-empty">未设置（可选）</span>';
  return policies.map((p) => deviceRuleChip(p, kind)).join('');
}
function deviceBaseTargetValue(device) {
  const p = device?.policy;
  if (!p || p.mode === 'follow') return '';
  return deviceTargetValue(p);
}
function defaultDeviceExceptionTarget(device) {
  return deviceBaseTargetValue(device) === 'policy:国外' ? 'policy:国内' : 'policy:国外';
}
function deviceExceptionSameAsBase(device, policy) {
  const base = deviceBaseTargetValue(device);
  return Boolean(base) && targetValueOf(policy) === base;
}
function matchBadge(m) {
  if (!m) return '<span class="badge warn">未识别</span>';
  if (m.source === 'item') return `<span class="badge accent">${esc(m.itemName)}</span>`;
  if (m.source === 'policy') return `<span class="badge">${esc(m.policy)}</span>`;
  return '<span class="badge warn">未识别</span>';
}
function lookupButton(host) {
  if (!host) return '';
  const ip = isIpHost(host);
  return `<button class="btn tiny" data-action="lookup-host" data-host="${esc(host)}">${ip ? '反查域名' : '关联 IP'}</button>`;
}
function toast(msg, type = 'ok') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  el.style.display = 'block';
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.style.display = 'none'; }, 4200);
}
function setBusy(on, text = '正在处理…') {
  S.busy = on;
  const el = $('#busy');
  if (!el) return;
  el.style.display = on ? 'flex' : 'none';
  const t = $('#busy-text');
  if (t) t.textContent = text;
  const btn = $('#btn-apply');
  if (btn) btn.disabled = on || !S.state || !(S.state.pending || S.state.drift);
}
function showLogin() {
  $('#login').style.display = 'flex';
  $('#main').style.display = 'none';
  $('#login-password').value = '';
  $('#login-password').focus();
}
function showMain() {
  $('#login').style.display = 'none';
  $('#main').style.display = '';
}
function classLabel(c) {
  return c === 'direct' ? '直连' : c === 'reject' ? '拒绝' : '代理';
}
function engineLabel(id) {
  return {
    openbox: 'OpenBox',
    openclash: 'OpenClash',
    passwall: 'Passwall',
    shadowsocksr: 'ShadowSocksR Plus+',
    conflict: '多个引擎',
  }[id] || id;
}
function categoryName(id) {
  const c = (S.catalog?.categories || []).find((x) => x.id === id);
  return c ? c.name : '未分类';
}
function isDomesticCategoryId(id) {
  if (!id) return false;
  if (id === 'cn') return true;
  const cats = S.catalog?.categories || [];
  let cur = cats.find((c) => c.id === id) || null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    if (cur.id === 'cn') return true;
    seen.add(cur.id);
    cur = cur.parent_id ? (cats.find((c) => c.id === cur.parent_id) || null) : null;
  }
  return false;
}
function subName(id) {
  return (S.catalog?.targets?.auto?.subs || []).find((s) => s.id === id)?.name || id;
}
function effectiveCategoryTargetForClient(categoryId) {
  const cats = S.catalog?.categories || [];
  const byId = new Map(cats.map((c) => [c.id, c]));
  let cur = byId.get(categoryId) || null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.target_mode) return { ...cur, category_id: cur.id, category_name: cur.name };
    cur = cur.parent_id ? (byId.get(cur.parent_id) || null) : null;
  }
  return null;
}
function targetLabel(item) {
  if (!item) return '未设置';
  const v = item.target_value || '';
  switch (item.target_mode) {
    case 'direct': return '直连';
    case 'reject': return '拒绝';
    case 'inherit': return '沿用原策略';
    case 'category': {
      const effective = effectiveCategoryTargetForClient(item.category_id);
      if (!effective || effective.target_mode === 'category') return '跟随组默认（未设置）';
      return `跟随组默认（${targetLabel({
        target_mode: effective.target_mode,
        target_value: effective.target_value,
        target_subscription: effective.target_subscription,
      })}）`;
    }
    case 'policy': return `跟随策略 ${v}`;
    case 'group': return `节点组 ${v}`;
    case 'node': return `指定节点 ${v}`;
    case 'auto_all': return '自动优选（全部节点）';
    case 'auto_sub': return `自动优选（${subName(item.target_subscription)}）`;
    default: return v || '未设置';
  }
}
function targetValueOf(item) {
  if (!item) return 'policy:国外';
  switch (item.target_mode) {
    case 'direct': return 'direct';
    case 'reject': return 'reject';
    case 'inherit': return 'inherit';
    case 'category': return 'category';
    case 'auto_all': return 'auto_all';
    case 'auto_sub': return 'auto_sub:' + (item.target_subscription || '');
    case 'policy': return 'policy:' + (item.target_value || '');
    case 'group': return 'group:' + (item.target_value || '');
    case 'node': return 'node:' + (item.target_value || '');
    default: return 'policy:国外';
  }
}
function devicePolicyLabel(policy) {
  if (!policy || policy.mode === 'follow') return '跟随应用库';
  switch (policy.mode) {
    case 'direct': return '直连';
    case 'reject': return '拒绝';
    case 'policy': return policy.outbound === '国内' ? '全部国内' : `策略 ${policy.outbound || ''}`;
    case 'group': return `节点组 ${policy.outbound || ''}`;
    case 'node': return `节点 ${policy.outbound || ''}`;
    case 'auto_all': return '自动优选（全部）';
    case 'auto_sub': return `自动优选（${subName(policy.outbound)}）`;
    default: return policy.mode;
  }
}
function deviceTargetValue(policy) {
  if (!policy || policy.mode === 'follow') return 'policy:国外';
  switch (policy.mode) {
    case 'direct': return 'direct';
    case 'reject': return 'reject';
    case 'auto_all': return 'auto_all';
    case 'auto_sub': return 'auto_sub:' + (policy.outbound || '');
    case 'policy':
    case 'group':
    case 'node': return policy.mode + ':' + (policy.outbound || '');
    default: return 'policy:国外';
  }
}
function parseTarget(value) {
  if (value === 'direct') return { target_mode: 'direct', target_value: '直连', target_subscription: '' };
  if (value === 'reject') return { target_mode: 'reject', target_value: '拒绝', target_subscription: '' };
  if (value === 'inherit') return { target_mode: 'inherit', target_value: '', target_subscription: '' };
  if (value === 'category') return { target_mode: 'category', target_value: '', target_subscription: '' };
  if (value === 'auto_all') return { target_mode: 'auto_all', target_value: '', target_subscription: '' };
  if (value.startsWith('auto_sub:')) return { target_mode: 'auto_sub', target_value: '', target_subscription: value.slice(9) };
  if (value.startsWith('policy:')) return { target_mode: 'policy', target_value: value.slice(7), target_subscription: '' };
  if (value.startsWith('group:')) return { target_mode: 'group', target_value: value.slice(6), target_subscription: '' };
  if (value.startsWith('node:')) return { target_mode: 'node', target_value: value.slice(5), target_subscription: '' };
  return { target_mode: 'policy', target_value: '国外', target_subscription: '' };
}
function ruleSummary(item) {
  const rules = item.rules || [];
  const parts = rules.slice(0, 3).map((r) => `${r.type}:${r.value}`);
  return parts.join(' · ') + (rules.length > 3 ? ` · 等 ${rules.length} 条` : '');
}

async function api(path, method = 'GET', body) {
  const opts = { method, headers: {} };
  const token = getToken();
  if (token) opts.headers.Authorization = 'Bearer ' + token;
  if (method !== 'GET') {
    opts.headers['X-SPLM'] = '1';
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  const res = await fetch(path, opts);
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401 && path !== '/api/login') {
    clearToken();
    showLogin();
    const e = new Error('请先登录');
    e.unauthorized = true;
    throw e;
  }
  if (!res.ok) {
    const e = new Error(data.message || data.error || `HTTP ${res.status}`);
    e.data = data;
    throw e;
  }
  return data;
}

async function loadCore() {
  const [state, catalog] = await Promise.all([api('/api/state'), api('/api/catalog')]);
  S.state = state;
  S.catalog = catalog;
}
async function loadDiscovery(force = false) {
  if (S.loadingDiscovery) return;
  S.loadingDiscovery = true;
  try {
    render();
    const q = (force ? '&refresh=1' : '') + '&_=' + Date.now();
    const results = await Promise.allSettled([
      api('/api/discovery?hours=168' + q),
      api('/api/discovery/live?active=1&limit=2000&_=' + Date.now()),
    ]);
    if (results[0].status === 'fulfilled') S.discovery = results[0].value;
    if (results[1].status === 'fulfilled') S.discoveryLive = results[1].value;
    const failed = results.find((r) => r.status === 'rejected');
    if (failed && !failed.reason?.unauthorized) {
      toast('读取发现数据失败：' + (failed.reason?.message || '未知错误'), 'error');
    }
  } catch (e) {
    if (!e.unauthorized) toast('读取发现数据失败：' + e.message, 'error');
  } finally {
    S.loadingDiscovery = false;
    try { render(); } catch (e) { console.error(e); }
  }
}
async function pollCollectionAiJob(id) {
  if (!id || S.collectionAiPolling) return;
  S.collectionAiPolling = true;
  try {
    for (let i = 0; i < 240; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      if (!getToken()) return;
      let st;
      try {
        st = await api('/api/collection-ai/job/' + encodeURIComponent(id));
      } catch (e) {
        if (e.unauthorized) return;
        continue;
      }
      if (S.discovery) {
        S.discovery.collectionAi = {
          ...(S.discovery.collectionAi || {}),
          job: st.job,
          busy: st.job?.status === 'running',
        };
        if (S.tab === 'discovery') render();
      }
      if (!st.job || st.job.status !== 'running') {
        try { await loadDiscovery(true); } catch {}
        try { await loadCore(); } catch {}
        if (S.tab === 'discovery') render();
        if (st.job?.status === 'done') {
          const s = st.job.summary || {};
          toast(s.dryRun ? '月度 AI 试运行完成' : `月度 AI 完成：修改 ${Number(s.changed || 0)}，保持 ${Number(s.kept || 0)}`);
        } else if (st.job?.status === 'error') {
          toast('月度 AI 失败：' + (st.job.error?.message || '未知错误'), 'error');
        }
        return;
      }
    }
  } finally {
    S.collectionAiPolling = false;
  }
}
const DISCOVERY_AUTO_MS = 5000;
function captureDiscoveryScroll() {
  return {
    y: window.scrollY || 0,
    wraps: $$('#view .table-wrap').map((el) => el.scrollTop),
  };
}
function restoreDiscoveryScroll(pos) {
  if (!pos) return;
  try { window.scrollTo(0, pos.y); } catch {}
  $$('#view .table-wrap').forEach((el, i) => {
    if (pos.wraps[i] != null) el.scrollTop = pos.wraps[i];
  });
}
function discoveryModalOpen() {
  return $$('.modal-backdrop').some((el) => el && el.style.display !== 'none');
}
function discoveryInputFocused() {
  const active = document.activeElement;
  return Boolean(active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && active.closest?.('#view'));
}
async function pollDiscovery() {
  if (S.loadingDiscovery || S.discoveryPolling) return;
  if (S.tab !== 'discovery' || !getToken()) return;
  S.discoveryPolling = true;
  try {
    const q = '&_=' + Date.now();
    const results = await Promise.allSettled([
      api('/api/discovery?hours=168' + q),
      api('/api/discovery/live?active=1&limit=2000&_=' + Date.now()),
    ]);
    // A manual "重新统计" started while this poll was in flight; let it win.
    if (S.loadingDiscovery) return;
    let updated = false;
    if (results[0].status === 'fulfilled') { S.discovery = results[0].value; updated = true; }
    if (results[1].status === 'fulfilled') { S.discoveryLive = results[1].value; updated = true; }
    if (updated && S.tab === 'discovery') {
      const pos = captureDiscoveryScroll();
      try { render(); } finally { restoreDiscoveryScroll(pos); }
    }
  } catch (e) {
    // Background polling stays quiet; an unauthorized reply already shows login.
    if (e && !e.unauthorized) console.warn('发现页自动刷新失败:', e.message || e);
  } finally {
    S.discoveryPolling = false;
  }
}
function discoveryAutoTick() {
  if (!S.discoveryAuto || S.tab !== 'discovery' || !getToken()) return;
  if (document.hidden || !S.discovery || S.loadingDiscovery || S.discoveryPolling) return;
  if (discoveryModalOpen() || discoveryInputFocused()) return;
  pollDiscovery();
}
async function loadProxies() {
  if (S.loadingProxies) return;
  S.loadingProxies = true;
  try {
    S.proxies = await api('/api/proxies');
  } catch (e) {
    if (!e.unauthorized) toast('读取节点数据失败：' + e.message, 'error');
  } finally {
    S.loadingProxies = false;
  }
}
async function loadFallback() {
  if (S.fallbackLoading) return;
  S.fallbackLoading = true;
  try {
    S.fallback = await api('/api/fallback');
  } catch (e) {
    if (!e.unauthorized) toast('读取 GitHub 兜底失败：' + e.message, 'error');
  } finally {
    S.fallbackLoading = false;
    try { render(); } catch (e) { console.error(e); }
  }
}
async function loadDiagnostics() {
  try {
    const [snap, aud] = await Promise.all([api('/api/snapshots'), api('/api/audit')]);
    S.snapshots = snap.snapshots || [];
    S.audit = aud.audit || [];
  } catch (e) {
    if (!e.unauthorized) toast('读取诊断信息失败：' + e.message, 'error');
  }
}
async function openTab(tab, reload = false) {
  S.tab = tab;
  const jobs = [];
  if (tab === 'discovery' && (reload || !S.discovery || !S.discoveryLive)) jobs.push(loadDiscovery());
  if (tab === 'fallback' && (reload || !S.fallback)) jobs.push(loadFallback());
  if (tab === 'nodes' && (reload || !S.proxies)) jobs.push(loadProxies());
  if (tab === 'diagnostics' && (reload || !S.snapshots)) jobs.push(loadDiagnostics());
  render();
  try {
    await Promise.all(jobs);
  } catch (e) {
    if (!e.unauthorized) toast(e.message, 'error');
  }
  render();
}
async function afterMutation() {
  S.discovery = null;
  S.discoveryLive = null;
  S.fallback = null;
  S.proxies = null;
  S.snapshots = null;
  S.audit = null;
  await loadCore();
  if (S.tab === 'discovery') await loadDiscovery();
  if (S.tab === 'fallback') await loadFallback();
  if (S.tab === 'nodes') await loadProxies();
  if (S.tab === 'diagnostics') await loadDiagnostics();
  render();
}

/* ----------------------------- rendering ----------------------------- */

function renderHeader() {
  if (!S.state) return;
  const st = S.state;
  const active = st.activeEngine || '';
  const kernel = st.openbox?.kernel?.kernel || '—';
  const blocked = Boolean(active && active !== 'openbox');
  const bits = [];
  let dot = 'bad';
  let text = '无代理数据面运行';
  if (active === 'conflict') text = '多个代理引擎同时运行';
  else if (active === 'openbox') { dot = 'ok'; text = `OpenBox 运行中 · ${kernel}`; }
  else if (active) { dot = 'ok'; text = `${engineLabel(active)} 运行中`; }
  bits.push(`<span class="status-dot ${dot}"></span><span>${esc(text)}</span>`);
  if (blocked) bits.push('<span class="badge warn">OpenBox 规则暂不可应用</span>');
  if (st.pending) bits.push('<span class="badge warn">有未应用更改</span>');
  if (st.drift) bits.push('<span class="badge danger">配置漂移</span>');
  if (st.errors?.length) bits.push(`<span class="badge danger">${st.errors.length} 个错误</span>`);
  $('#top-status').innerHTML = bits.join('');
  const btn = $('#btn-apply');
  if (btn) {
    btn.disabled = S.busy || blocked || !(st.pending || st.drift);
    btn.textContent = blocked ? '引擎切换适配器待接入' : (st.pending ? '应用更改' : st.drift ? '修复漂移' : '已同步');
    btn.title = blocked ? '当前数据面不是 OpenBox；为避免双引擎冲突，OpenBox apply 已禁用' : '';
  }
}

const PRECEDENCE_FALLBACK_LAYERS = [
  { key: 'global-force', label: '全局强制条目', description: '应用库中勾选“所有设备强制”的条目' },
  { key: 'device-item', label: '设备应用库例外', description: '可选：每台设备第三层' },
  { key: 'device-group', label: '设备应用库组例外', description: '可选：每台设备第二层' },
  { key: 'github', label: 'GitHub 专用兜底', description: 'GitHub 专用路由（经 Github 代理组，如启用）' },
  { key: 'device-base', label: '设备基础策略', description: '每台设备第一层' },
  { key: 'library-app', label: '应用库显式应用', description: '同层 priority 数值越小越先' },
  { key: 'library-ranking', label: '应用库组/聚合规则', description: '同层 priority 数值越小越先' },
  { key: 'auto-collect', label: '自动归集', description: '始终最低' },
];
const PRECEDENCE_BAND_SPEC = [
  { key: 'override', label: '覆盖层', description: '全局强制 > 设备应用例外 > 设备应用库组例外（设备二、三层可选）',
    keys: ['global-force', 'device-item', 'device-group'] },
  { key: 'base', label: '基础层', description: 'GitHub 专用兜底 > 设备基础策略',
    keys: ['github', 'device-base'] },
  { key: 'library', label: '应用库层', description: '显式应用 > 应用库组 / 聚合规则 > 自动归集',
    keys: ['library-app', 'library-ranking', 'auto-collect'] },
];
function precedenceBandsFromLayers(layers) {
  return PRECEDENCE_BAND_SPEC.map((spec) => {
    const sublayers = spec.keys.map((key) => (layers || []).find((l) => l.key === key)).filter(Boolean);
    return {
      key: spec.key, label: spec.label, description: spec.description, sublayers,
      count: sublayers.reduce((n, l) => n + (Number(l.count) || 0), 0),
    };
  });
}
const PRECEDENCE_FALLBACK_BANDS = precedenceBandsFromLayers(PRECEDENCE_FALLBACK_LAYERS);

function renderPrecedenceGuide() {
  const layers = S.state?.summary?.precedenceLayers?.length
    ? S.state.summary.precedenceLayers
    : PRECEDENCE_FALLBACK_LAYERS;
  const bands = S.state?.summary?.precedenceBands?.length
    ? S.state.summary.precedenceBands
    : precedenceBandsFromLayers(layers);
  const chain = bands.map((l) => {
    const count = Number.isFinite(Number(l.count)) && l.count !== undefined ? `（${Number(l.count)}）` : '';
    return `<span class="badge accent" title="${esc(l.description || '')}">${esc(l.label)}${count}</span>`;
  }).join('<span class="muted"> › </span>');
  const subChain = layers.map((l, idx) => {
    const count = Number.isFinite(Number(l.count)) && l.count !== undefined ? `（${Number(l.count)}）` : '';
    return `<span class="badge" title="${esc(l.description || '')}">${idx + 1}. ${esc(l.label)}${count}</span>`;
  }).join('<span class="muted"> › </span>');
  return `<div class="card" id="precedence-guide"><div class="between"><div><h2>分流生效权级 <span class="badge accent">高 → 低</span></h2>
    <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:4px">${chain}</div></div></div>
    <p class="hint">系统按 <strong>3 个主层</strong>生效，主层之间顺序固定；每个主层内部由面板自动按具体度 / 子顺序处理，不需要手工调整层间 priority。设备第二、三层例外都是可选，留空时不会生成规则。</p>
    <details class="precedence-details"><summary>查看系统自动子顺序（${layers.length} 个子步骤）</summary>
      <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:4px">${subChain}</div>
      <p class="hint">覆盖层内：全局强制 &gt; 设备应用例外 &gt; 设备应用库组例外（后两者可选，应用例外优先于组例外）。基础层内：GitHub 专用兜底 &gt; 设备基础策略，所以显式设备例外可以覆盖 GitHub，而通用基础策略不会破坏 GitHub 专用路由。应用库层内：显式应用 &gt; 应用库组 / 聚合规则 &gt; 自动归集。同一子层内 priority 数值越小越先；子层之间 priority 不改变顺序。</p>
    </details>
    <p class="hint">更前置的还有 OpenBox/防火墙层：局域网/私网直连、回环保护和 CN IPv4 直连旁路；这些不由本面板应用库规则覆盖。未添加设备或基础策略为“跟随应用库”的设备按应用库规则分流。</p></div>`;
}

function itemTierLabel(item) {
  if (item?.force_global) return '全局强制';
  if (item?.kind === 'ranking') return '应用库组/聚合';
  if (item?.kind === 'auto-collect') return '自动归集';
  return '显式应用';
}
function render() {
  if (!S.state || !S.catalog) return;
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.tab));
  renderHeader();
  const view = $('#view');
  if (S.tab === 'overview') view.innerHTML = renderOverview();
  else if (S.tab === 'library') view.innerHTML = renderLibrary();
  else if (S.tab === 'ai') view.innerHTML = renderAiSearch();
  else if (S.tab === 'discovery') view.innerHTML = renderDiscovery();
  else if (S.tab === 'fallback') view.innerHTML = renderFallback();
  else if (S.tab === 'nodes') view.innerHTML = renderNodes();
  else if (S.tab === 'engines') view.innerHTML = renderEngines();
  else if (S.tab === 'diagnostics') view.innerHTML = renderDiagnostics();
  bindAfterRender();
}

function renderOverview() {
  const st = S.state;
  const sum = st.summary || {};
  const lib = st.library || {};
  const ob = st.openbox || {};
  const eng = st.engines || {};
  const warnings = st.warnings || [];
  const errors = st.errors || [];
  let html = '';
  if (st.drift) {
    html += `<div class="banner danger"><strong>配置漂移：</strong>OpenBox 当前运行配置与上次应用不一致（可能被面板或守护脚本回滚）。点击“应用更改”可恢复。</div>`;
  }
  const activeEngine = st.activeEngine || '';
  const engineBlocked = Boolean(activeEngine && activeEngine !== 'openbox');
  if (activeEngine === 'conflict') {
    html += `<div class="banner danger"><strong>多数据面冲突：</strong>检测到多个代理引擎同时运行，请只保留一个，避免防火墙/TUN 冲突。</div>`;
  } else if (engineBlocked) {
    html += `<div class="banner"><strong>引擎占用：</strong>当前数据面是 ${esc(engineLabel(activeEngine))}，OpenBox 规则暂不可应用。多引擎切换适配器未接入前，OpenBox apply/rollback 已在服务端禁用。</div>`;
  }
  if (errors.length) {
    html += `<div class="banner danger"><strong>需要处理的问题</strong><ul>${errors.map((e) => `<li>${esc(e.message || e)}</li>`).join('')}</ul></div>`;
  }
  if (warnings.length) {
    html += `<div class="banner"><strong>提示</strong><ul>${warnings.slice(0, 20).map((w) => `<li>${esc(w.message || w)}</li>`).join('')}</ul></div>`;
  }
  html += `<div class="grid cols-4">
    <div class="stat"><div class="label">应用库</div><div class="value">${sum.enabledItems ?? 0}</div><div class="sub">已启用 / 共 ${lib.items ?? 0} 个</div></div>
    <div class="stat"><div class="label">应用库规则段</div><div class="value">${sum.targetGroups ?? 0}</div><div class="sub">${sum.routeRules ?? 0} 条路由规则 · 唯一目标 ${sum.targetGroupsUnique ?? '—'}</div></div>
    <div class="stat"><div class="label">DNS 规则</div><div class="value">${sum.dnsRules ?? 0}</div><div class="sub">自动按目标分类</div></div>
    <div class="stat"><div class="label">节点</div><div class="value">${sum.nodesTotal ?? 0}</div><div class="sub">可用 ${sum.nodesAvailable ?? 0} · 按需加载 ${sum.nodesRequired ?? 0}</div></div>
  </div>`;
  html += `<div class="card" style="margin-top:14px">
    <div class="between"><div><h2>${st.pending ? '有未应用的更改' : st.drift ? '配置漂移' : '已与 OpenBox 同步'}</h2>
      <p class="muted small">${engineBlocked ? '当前数据面不是 OpenBox，OpenBox 规则应用已禁用；请等待多引擎切换适配器接入。' : '应用会重启 OpenBox 内核（约 5–10 秒），网络可能短暂中断。只修改应用库不会立即生效，需要点击“应用更改”。'}</p></div>
      <div class="row"><button class="btn primary" data-action="apply" ${S.busy || engineBlocked || !(st.pending || st.drift) ? 'disabled' : ''}>${engineBlocked ? '引擎切换适配器待接入' : (st.pending ? '应用更改' : st.drift ? '修复漂移' : '已同步')}</button>
      <button class="btn" data-action="refresh">刷新</button></div>
    </div>
  </div>`;
  html += renderPrecedenceGuide();
  const groups = sum.targetGroupsList || [];
  html += `<div class="card"><h2>应用库规则生效顺序（从上到下）</h2>
    <p class="hint">这里是应用库条目（含全局强制）的实际规则段顺序；同一目标因权级/层内优先级不同会拆成多段。完整 3 主层见上方“分流生效权级”。</p>`;
  if (!groups.length) html += `<div class="empty">还没有启用的应用规则</div>`;
  else {
    html += `<div class="table-wrap"><table><thead><tr><th>顺序</th><th>权级</th><th>层内优先级</th><th>目标</th><th>类型</th><th>应用</th><th>匹配条件</th></tr></thead><tbody>`;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const c = g.conditions || {};
      const cs = [];
      if (c.domain) cs.push(`精确域名 ${c.domain}`);
      if (c.suffix) cs.push(`后缀 ${c.suffix}`);
      if (c.keyword) cs.push(`关键词 ${c.keyword}`);
      if (c.ruleSet) cs.push(`规则集 ${c.ruleSet}`);
      if (c.ip) cs.push(`IP ${c.ip}`);
      if (c.port) cs.push(`端口 ${c.port}`);
      const names = (g.itemNames || []).join('、');
      const more = Number(g.items || 0) > (g.itemNames || []).length ? ` 等 ${g.items} 个` : '';
      html += `<tr><td>${gi + 1}</td><td><span class="badge">${esc(g.tierLabel || '')}</span></td><td>${g.priority ?? '—'}</td><td><strong>${esc(g.outbound)}</strong></td><td><span class="badge">${classLabel(g.class)}</span></td><td class="small">${esc((names + more).trim() || '—')}</td><td>${esc(cs.join(' · ') || '—')}</td></tr>`;
    }
    html += `</tbody></table></div>`;
  }
  html += `</div>`;
  html += `<div class="card" style="margin-top:14px"><div class="between"><div><h2>设备策略</h2>
    <p class="muted small">${((sum.devicePolicies ?? 0) || (sum.deviceGroupPolicies ?? 0) || (sum.deviceItemPolicies ?? 0)) ? `基础 ${sum.devicePolicies ?? 0} 个，可选应用库组例外 ${sum.deviceGroupPolicies ?? 0} 个，可选应用库例外 ${sum.deviceItemPolicies ?? 0} 个，共 ${(sum.deviceRules ?? 0) + (sum.deviceGroupRules ?? 0) + (sum.deviceItemRules ?? 0)} 条设备规则。` : '全部设备跟随应用库。'}</p></div>
    <button class="btn" data-action="tab" data-tab="discovery">去设备分流中心</button></div></div>`;
  html += `<div class="grid cols-2" style="margin-top:14px">
    <div class="card"><h2>OpenBox / 引擎</h2>
      <table><tbody>
        <tr><td>Open-Box</td><td>${ob.running ? '<span class="badge ok">运行中</span>' : '<span class="badge danger">未运行</span>'} · ${esc(ob.kernel?.kernel || '—')}</td></tr>
        <tr><td>sing-box</td><td>${esc(ob.kernel?.singbox || '—')}</td></tr>
        <tr><td>mihomo</td><td>${esc(ob.kernel?.mihomo || '—')}</td></tr>
        <tr><td>OpenClash</td><td>${eng.openclash?.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">未启用/未配置</span>'}</td></tr>
        <tr><td>Passwall</td><td>${eng.passwall?.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">未启用</span>'}</td></tr>
        <tr><td>ShadowSocksR Plus+</td><td>${eng.shadowsocksr?.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">未启用/未配置</span>'}</td></tr>
      </tbody></table>
      <p class="hint">当前数据面为 OpenBox；OpenClash / Passwall / ShadowSocksR Plus+ 已接入“规则导入”（只写原生规则，不启用、不启动、不切换数据面），数据面切换仍待接入。OpenBox 面板可正常应用/重启/升级，本面板按当前配置模式（redirect/TUN）安全叠加。</p>
    </div>
    <div class="card"><h2>怎么用</h2>
      <ul class="muted small" style="margin:0;padding-left:18px;line-height:1.9">
        <li>在「应用库」里编辑应用的匹配规则和分流目标。</li>
        <li>目标可跟随 OpenBox 现有分流策略，也可指定节点组、具体节点或自动优选。</li>
        <li>到「发现」查看每台设备最近访问的域名，把未识别站点一键加入库。</li>
        <li>修改后点击「应用更改」；节点会按需加载，不会一次加载全部订阅节点。</li>
      </ul>
    </div>
  </div>`;
  return html;
}

function categoryById(id) {
  return (S.catalog?.categories || []).find((c) => c.id === id) || null;
}
function categoryFilterInfo() {
  const cats = S.catalog?.categories || [];
  const top = cats.find((c) => c.id === S.categoryFilter && !c.parent_id) || null;
  const selectedSub = S.subcategoryFilter && S.subcategoryFilter !== 'all'
    ? (cats.find((c) => c.id === S.subcategoryFilter) || null)
    : null;
  if (selectedSub) {
    return { ids: new Set([selectedSub.id]), label: selectedSub.name, virtual: selectedSub.virtual_kind || '', category: selectedSub };
  }
  if (top) {
    return {
      ids: new Set([top.id, ...cats.filter((c) => c.parent_id === top.id).map((c) => c.id)]),
      label: top.name,
      virtual: top.virtual_kind || '',
      category: top,
    };
  }
  return { ids: null, label: '全部应用', virtual: '', category: null };
}
function bulkCandidatesForCurrentFilter() {
  const src = categoryFilterInfo();
  if (src.virtual) return [];
  const items = S.catalog?.items || [];
  return src.ids ? items.filter((it) => src.ids.has(it.category_id || '')) : items.slice();
}

function renderLibrary() {
  const cats = S.catalog?.categories || [];
  const items = S.catalog?.items || [];
  const topCats = cats.filter((c) => !c.parent_id);
  const currentTop = topCats.find((c) => c.id === S.categoryFilter) || null;
  const selectedSub = S.subcategoryFilter && S.subcategoryFilter !== 'all'
    ? (cats.find((c) => c.id === S.subcategoryFilter) || null)
    : null;
  const domesticIds = new Set(cats
    .filter((c) => !c.virtual_kind && (c.id === 'cn' || c.parent_id === 'cn'))
    .map((c) => c.id));
  const manageCat = selectedSub || currentTop;
  const manageChildren = manageCat ? cats.filter((c) => c.parent_id === manageCat.id) : [];
  const manageHasVirtualChild = manageChildren.some((c) => c.virtual_kind);
  const manageDirectCount = manageCat ? items.filter((it) => (it.category_id || '') === manageCat.id).length : 0;
  const manageTreeIds = manageCat ? new Set([manageCat.id, ...manageChildren.map((c) => c.id)]) : null;
  const manageSubtreeCount = manageCat ? items.filter((it) => manageTreeIds.has(it.category_id || '')).length : 0;
  const manageEffectiveTarget = manageCat ? effectiveCategoryTargetForClient(manageCat.id) : null;
  const manageGroupDefaultItems = manageCat ? items.filter((it) => it.target_mode === 'category' && manageTreeIds.has(it.category_id || '')).length : 0;
  const filterInfo = categoryFilterInfo();
  const bulkCandidateItems = bulkCandidatesForCurrentFilter();
  const bulkDisabled = filterInfo.virtual === 'favorite' || !bulkCandidateItems.length;
  const bulkTitle = filterInfo.virtual === 'favorite'
    ? '“本人常用”是附加标记视图，请进入具体分组后迁移'
    : (bulkCandidateItems.length ? '批量迁移当前分组中的应用' : '当前分组没有可迁移的应用');
  let html = renderPrecedenceGuide() + `<div class="chips">
    <button class="chip ${S.categoryFilter === 'all' ? 'active' : ''}" data-action="filter" data-category="all">全部</button>`;
  for (const c of topCats) {
    html += `<button class="chip ${S.categoryFilter === c.id ? 'active' : ''}" data-action="filter" data-category="${esc(c.id)}">${esc(c.icon || '')} ${esc(c.name)}</button>`;
  }
  html += `<button class="chip dashed" data-action="add-category">+ 分类</button></div>`;
  if (currentTop) {
    const children = cats.filter((c) => c.parent_id === currentTop.id);
    html += `<div class="chips subchips">
      <button class="chip ${S.subcategoryFilter === 'all' ? 'active' : ''}" data-action="filter" data-category="${esc(currentTop.id)}" data-sub="all">全部</button>`;
    for (const c of children) {
      html += `<button class="chip ${S.subcategoryFilter === c.id ? 'active' : ''}" data-action="filter" data-category="${esc(currentTop.id)}" data-sub="${esc(c.id)}">${esc(c.icon || '')} ${esc(c.name)}</button>`;
    }
    html += `<button class="chip dashed" data-action="add-subcategory" data-parent="${esc(currentTop.id)}">+ 子分组</button></div>`;
  }
  if (selectedSub?.virtual_kind === 'favorite') {
    html += `<p class="hint" style="margin-top:-4px">“国内-本人常用”是附加标记：这里显示所有带该标记的国内条目，条目仍保留各自的语义子分组；可点条目上的“取消本人常用”移出。</p>`;
  }
  if (manageCat) {
    html += `<div class="row" style="margin:-4px 0 12px">`;
    if (manageCat.virtual_kind) {
      html += `<span class="badge">当前分组：${esc(manageCat.name)}</span><span class="muted small">附加标记视图，不能重命名或删除</span>`;
    } else {
      html += `<span class="badge accent">当前分组：${esc(manageCat.name)}</span>`;
      const defaultText = manageEffectiveTarget
        ? `组默认：${targetLabel(manageEffectiveTarget)}${manageEffectiveTarget.category_id !== manageCat.id ? `（继承 ${manageEffectiveTarget.category_name}）` : ''}`
        : '组默认：未设置';
      html += `<span class="badge${manageEffectiveTarget ? ' accent' : ''}">${esc(defaultText)}</span>`;
      html += `<button class="btn small" data-action="category-target-open" data-id="${esc(manageCat.id)}" title="${manageGroupDefaultItems ? `${manageGroupDefaultItems} 个应用跟随组默认目标` : '当前没有应用跟随组默认目标'}">🎯 组默认目标</button>`;
      html += `<button class="btn small" data-action="rename-category" data-id="${esc(manageCat.id)}">✏️ 重命名</button>`;
      const delTitle = manageHasVirtualChild ? '该分组包含虚拟筛选子分组，不能删除' : '删除这个分组';
      html += `<button class="btn small danger" data-action="delete-category" data-id="${esc(manageCat.id)}" ${manageHasVirtualChild ? 'disabled' : ''} title="${esc(delTitle)}">🗑 删除分组</button>`;
      html += `<span class="muted small">应用 ${manageSubtreeCount} 个${manageChildren.length ? '（含子分组）' : ''}`;
      if (manageChildren.length) html += ` · 直属 ${manageDirectCount} · 子分组 ${manageChildren.length}`;
      if (manageGroupDefaultItems) html += ` · 跟随组默认 ${manageGroupDefaultItems} 个`;
      html += `</span>`;
      if (manageHasVirtualChild) html += `<span class="muted small">含虚拟筛选子分组，暂不能删除</span>`;
    }
    html += `</div>`;
  }
  html += `<div class="toolbar">
    <input id="item-search" type="search" placeholder="搜索应用 / 域名 / 目标" value="${esc(S.search)}">
    <button class="btn primary" data-action="add-item">+ 添加应用</button>
    <button class="btn" data-action="bulk-migrate-open" ${bulkDisabled ? 'disabled' : ''} title="${esc(bulkTitle)}">批量迁移</button>
    <span class="muted small" id="item-count"></span>
  </div>`;
  html += `<p class="hint">列表顺序即生效顺序：全局强制 → 显式应用 → 应用库组/聚合 → 自动归集；同一权级内层内优先级越小越先。修改权级/优先级后需点击“应用更改”。</p>`;
  html += `<div class="item-grid" id="item-grid">`;
  for (const item of items) {
    const enabled = item.enabled !== 0 && item.enabled !== false;
    const favorite = item.favorite === 1 || item.favorite === true;
    const isDomestic = domesticIds.has(item.category_id);
    const cat = categoryName(item.category_id);
    const search = `${item.name} ${cat} ${favorite ? '本人常用' : ''} ${targetLabel(item)} ${(item.rules || []).map((r) => `${r.type} ${r.value}`).join(' ')}`.toLowerCase();
    html += `<div class="item-card ${enabled ? '' : 'disabled'}" data-category="${esc(item.category_id || '')}" data-favorite="${favorite ? '1' : '0'}" data-search="${esc(search)}">
      <div class="item-head">
        <div class="item-icon">${esc(item.icon || '🧩')}</div>
        <div style="min-width:0;flex:1"><div class="item-title">${esc(item.name)}</div>
          <div class="item-meta"><span class="badge">${esc(cat)}</span><span class="badge ${item.force_global ? 'danger' : (item.kind === 'ranking' ? 'warn' : '')}">${esc(itemTierLabel(item))}</span><span class="badge">层内优先级 ${esc(item.priority)}</span>${favorite && isDomestic ? '<span class="badge accent">⭐ 本人常用</span>' : ''}${enabled ? '' : '<span class="badge">已停用</span>'}</div></div>
        <button class="toggle ${enabled ? 'on' : 'off'}" data-action="toggle-item" data-id="${esc(item.id)}">${enabled ? '已启用' : '已停用'}</button>
      </div>
      <div class="item-target">${esc(targetLabel(item))}</div>
      <div class="item-rules">${esc(ruleSummary(item))}</div>
      <div class="item-actions">
        ${isDomestic ? `<button class="btn small" data-action="toggle-favorite" data-id="${esc(item.id)}">${favorite ? '取消本人常用' : '设为本人常用'}</button>` : ''}
        <button class="btn small" data-action="edit-item" data-id="${esc(item.id)}">编辑</button>
        <button class="btn small danger" data-action="delete-item" data-id="${esc(item.id)}">删除</button>
      </div>
    </div>`;
  }
  html += `</div>`;
  return html;
}

function bulkVisibleItems() {
  const q = String(S.bulkSearch || '').trim().toLowerCase();
  const byId = new Map((S.catalog?.items || []).map((it) => [it.id, it]));
  return (S.bulkCandidates || []).map((id) => byId.get(id)).filter(Boolean).filter((it) => {
    if (!q) return true;
    const hay = `${it.name} ${categoryName(it.category_id)} ${targetLabel(it)} ${(it.rules || []).map((r) => `${r.type} ${r.value}`).join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
}
function updateBulkState() {
  const visible = bulkVisibleItems();
  const selected = new Set(S.bulkSelected);
  const count = document.getElementById('bulk-count');
  if (count) count.textContent = `已选 ${S.bulkSelected.length} / 当前 ${visible.length}`;
  const all = document.getElementById('bulk-all');
  if (all) {
    const allVisible = visible.length > 0 && visible.every((it) => selected.has(it.id));
    all.checked = allVisible;
    all.indeterminate = !allVisible && visible.some((it) => selected.has(it.id));
  }
  const confirm = document.getElementById('bulk-confirm');
  if (confirm) {
    confirm.disabled = S.bulkSelected.length === 0;
    confirm.textContent = `迁移选中（${S.bulkSelected.length}）`;
  }
}
function renderBulkList() {
  const list = document.getElementById('bulk-list');
  if (!list) return;
  const visible = bulkVisibleItems();
  if (!visible.length) {
    list.innerHTML = '<div class="empty">没有匹配的应用</div>';
    updateBulkState();
    return;
  }
  const selected = new Set(S.bulkSelected);
  list.innerHTML = visible.map((it) => {
    const cat = categoryName(it.category_id);
    return `<label class="bulk-row"><input type="checkbox" class="bulk-item-check" data-id="${esc(it.id)}" ${selected.has(it.id) ? 'checked' : ''}><span><strong>${esc(it.name)}</strong> <span class="badge">${esc(cat)}</span><div class="muted small">${esc(targetLabel(it))}</div></span></label>`;
  }).join('');
  updateBulkState();
}
function openBulkMigrate() {
  const src = categoryFilterInfo();
  if (src.virtual === 'favorite') return toast('“本人常用”是附加标记视图，请进入具体分组后再批量迁移', 'error');
  const candidates = bulkCandidatesForCurrentFilter();
  if (!candidates.length) return toast('当前分组没有可迁移的应用', 'error');
  S.bulkOpen = true;
  S.bulkCandidates = candidates.map((it) => it.id);
  S.bulkSelected = [];
  S.bulkSearch = String(S.search || '').trim();
  S.bulkSourceLabel = src.label;
  const search = document.getElementById('bulk-search');
  if (search) search.value = S.bulkSearch;
  const all = document.getElementById('bulk-all');
  if (all) { all.checked = false; all.indeterminate = false; }
  const target = document.getElementById('bulk-target');
  if (target) {
    target.innerHTML = '<option value="__choose__">请选择目标分组…</option>' + buildCategorySelect('');
    target.value = '__choose__';
  }
  const info = document.getElementById('bulk-info');
  if (info) {
    const searchHint = S.bulkSearch ? `；列表已带入当前搜索“${S.bulkSearch}”，可清空搜索查看全部` : '';
    info.textContent = `来源：${src.label} · 共 ${candidates.length} 个应用${searchHint}。勾选要迁移的应用，并选择目标分组。`;
  }
  renderBulkList();
  const modal = document.getElementById('bulk-modal');
  if (modal) modal.style.display = 'flex';
}
function closeBulkMigrate() {
  S.bulkOpen = false;
  S.bulkCandidates = [];
  S.bulkSelected = [];
  S.bulkSearch = '';
  const modal = document.getElementById('bulk-modal');
  if (modal) modal.style.display = 'none';
}
async function confirmBulkMigrate() {
  if (!S.bulkOpen) return;
  if (!S.bulkSelected.length) return toast('请先勾选要迁移的应用', 'error');
  const targetEl = document.getElementById('bulk-target');
  const target = targetEl ? targetEl.value : '__choose__';
  if (target === '__choose__') return toast('请选择目标分组', 'error');
  const dest = target ? categoryName(target) : '未分类';
  try {
    const res = await api('/api/items/bulk-category', 'POST', {
      ids: S.bulkSelected.slice(),
      category_id: target,
    });
    const moved = Number(res.moved) || 0;
    closeBulkMigrate();
    toast(moved ? `已迁移 ${moved} 个应用到「${dest}」` : '没有应用需要迁移（可能已经在目标分组）');
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('迁移失败：' + e.message, 'error');
  }
}
function openDeleteCategory(id) {
  const cat = categoryById(id);
  if (!cat) return;
  if (cat.virtual_kind) return toast('附加标记视图不能删除', 'error');
  const allCats = S.catalog?.categories || [];
  const children = allCats.filter((c) => c.parent_id === cat.id);
  if (children.some((c) => c.virtual_kind)) return toast('该分组包含虚拟筛选子分组，不能删除', 'error');
  const items = S.catalog?.items || [];
  const directCount = items.filter((it) => (it.category_id || '') === cat.id).length;
  S.deleteCategoryId = cat.id;
  const info = document.getElementById('category-delete-info');
  if (info) info.textContent = `删除分组「${cat.name}」。直属应用 ${directCount} 个${children.length ? `，子分组 ${children.length} 个` : ''}。`;
  const warn = document.getElementById('category-delete-warn');
  if (warn) {
    warn.textContent = [
      children.length ? '删除后子分组会升级为顶级分组，子分组及其应用不受影响。' : '',
      directCount ? '分组内直属应用会按下方选择迁移或设为未分类，应用本身不会被删除。' : '该分组没有直属应用。',
    ].filter(Boolean).join(' ');
  }
  const wrap = document.getElementById('category-delete-target-wrap');
  if (wrap) wrap.style.display = directCount ? '' : 'none';
  const target = document.getElementById('category-delete-target');
  if (target) {
    const fallback = cat.parent_id || '';
    target.innerHTML = buildCategorySelect(fallback, { excludeIds: [cat.id] });
    target.value = fallback;
  }
  const modal = document.getElementById('category-delete-modal');
  if (modal) modal.style.display = 'flex';
}
function closeDeleteCategory() {
  S.deleteCategoryId = null;
  const modal = document.getElementById('category-delete-modal');
  if (modal) modal.style.display = 'none';
}
async function confirmDeleteCategory() {
  const id = S.deleteCategoryId;
  if (!id) return;
  const cat = categoryById(id);
  const targetEl = document.getElementById('category-delete-target');
  const target = targetEl ? targetEl.value : '';
  try {
    const res = await api('/api/categories/' + encodeURIComponent(id), 'DELETE', { move_to: target });
    if (S.subcategoryFilter === id) S.subcategoryFilter = 'all';
    if (S.categoryFilter === id) {
      S.categoryFilter = cat?.parent_id || 'all';
      S.subcategoryFilter = 'all';
    }
    closeDeleteCategory();
    const moved = Number(res.moved) || 0;
    const promoted = Number(res.promoted) || 0;
    const bits = [];
    if (moved) bits.push(`迁移 ${moved} 个应用`);
    if (promoted) bits.push(`${promoted} 个子分组升级`);
    toast(`已删除分组${bits.length ? '，' + bits.join('，') : ''}`);
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('删除失败：' + e.message, 'error');
  }
}
async function renameCategory(id) {
  const cat = categoryById(id);
  if (!cat) return;
  if (cat.virtual_kind) return toast('附加标记视图不能重命名', 'error');
  const name = prompt(`重命名分组「${cat.name}」：`, cat.name);
  if (name === null) return;
  const next = String(name).trim();
  if (!next) return toast('分组名称不能为空', 'error');
  if (next === cat.name) return;
  try {
    await api('/api/categories/' + encodeURIComponent(id), 'PATCH', { name: next });
    toast('已重命名分组');
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('重命名失败：' + e.message, 'error');
  }
}

function openCategoryTargetModal(id) {
  const cat = categoryById(id);
  if (!cat || cat.virtual_kind) return;
  S.categoryTargetEditing = cat;
  const nameEl = document.getElementById('ct-name');
  if (nameEl) nameEl.textContent = cat.name;
  initTargetPickerHost('ct-target-picker', 'ct-target', cat.target_mode ? targetValueOf(cat) : '', 'category');
  const applyEl = document.getElementById('ct-apply-all');
  if (applyEl) applyEl.checked = false;
  const effective = effectiveCategoryTargetForClient(id);
  const effectiveEl = document.getElementById('ct-effective');
  if (effectiveEl) {
    effectiveEl.textContent = effective
      ? `当前生效：${targetLabel(effective)}${effective.category_id !== id ? `（继承自「${effective.category_name}」）` : '（本分组设置）'}`
      : '当前生效：未设置（没有可继承的父分组默认目标）';
  }
  const tree = categoryDescendantIds(id);
  const depend = (S.catalog?.items || []).filter((it) => it.target_mode === 'category' && tree.has(it.category_id || ''));
  const enabledCount = (S.catalog?.items || []).filter((it) => it.enabled !== 0 && it.enabled !== false && tree.has(it.category_id || '')).length;
  const countEl = document.getElementById('ct-count');
  if (countEl) countEl.textContent = `跟随组默认 ${depend.length} 个应用`;
  const warnEl = document.getElementById('ct-warning');
  if (warnEl) {
    const parts = [];
    if (enabledCount) parts.push(`本分组（含子分组）共有 ${enabledCount} 个已启用应用。`);
    if (depend.length) parts.push(`其中 ${depend.length} 个当前跟随组默认目标；修改或清除后若它们没有可继承的默认目标，保存会被拒绝，请先为这些应用选择具体目标。`);
    warnEl.textContent = parts.join(' ');
  }
  const modal = document.getElementById('category-target-modal');
  if (modal) modal.style.display = 'flex';
}
function closeCategoryTargetModal() {
  S.categoryTargetEditing = null;
  const modal = document.getElementById('category-target-modal');
  if (modal) modal.style.display = 'none';
}
async function saveCategoryTargetFromModal() {
  const cat = S.categoryTargetEditing;
  if (!cat) return;
  const value = document.getElementById('ct-target')?.value || '';
  const target = value
    ? parseTarget(value)
    : { target_mode: '', target_value: '', target_subscription: '' };
  const applyAll = Boolean(document.getElementById('ct-apply-all')?.checked);
  if (applyAll) {
    const parentEffective = cat.parent_id ? effectiveCategoryTargetForClient(cat.parent_id) : null;
    if (!value && !parentEffective) {
      return toast('当前分组及其父分组没有组默认目标，不能把应用切换为跟随组默认', 'error');
    }
    const tree = categoryDescendantIds(cat.id);
    const enabledCount = (S.catalog?.items || []).filter((it) => it.enabled !== 0 && it.enabled !== false && tree.has(it.category_id || '')).length;
    if (!confirm(`将本分组（含子分组）${enabledCount ? `的 ${enabledCount} 个已启用应用` : '的已启用应用'}全部改为“跟随应用库组默认目标”？这会覆盖它们原有的具体目标。`)) return;
  }
  try {
    const res = await api('/api/categories/' + encodeURIComponent(cat.id), 'PATCH', { ...target, apply_to_items: applyAll });
    closeCategoryTargetModal();
    const applied = Number(res?.applied) || 0;
    if (applied) toast(`组默认目标已保存，并已让 ${applied} 个应用跟随组默认，记得点击“应用更改”`);
    else toast(value ? '组默认目标已保存，记得点击“应用更改”' : '已取消本分组的默认目标，记得点击“应用更改”');
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('保存失败：' + e.message, 'error');
  }
}

function aiDefaultTarget(result) {
  return result?.region === 'foreign' ? 'policy:国外' : 'policy:国内';
}

function aiDefaultForm(result) {
  const hasDomain = Boolean((result.domains || []).length || (result.domainSuffixes || []).length);
  return {
    name: result.name || '',
    categoryId: result.suggestedCategoryId || '',
    target: aiDefaultTarget(result),
    useDomains: Boolean((result.domains || []).length),
    useSuffixes: Boolean((result.domainSuffixes || []).length),
    useIpv4: !hasDomain && Boolean((result.ipv4 || []).length),
    useIpv6: !hasDomain && Boolean((result.ipv6 || []).length),
  };
}

function aiFindExactItem(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  return (S.catalog?.items || []).find((it) => String(it.name || '').trim().toLowerCase() === key) || null;
}

function aiCoverage(result) {
  const domains = [...(result?.domains || []), ...(result?.domainSuffixes || [])];
  if (!domains.length) return [];
  const out = [];
  for (const item of (S.catalog?.items || [])) {
    let covered = '';
    for (const rule of item.rules || []) {
      const v = String(rule.value || '').toLowerCase();
      if (!v) continue;
      if (rule.type === 'domainSuffix') {
        if (domains.some((d) => d === v || d.endsWith('.' + v))) { covered = 'domainSuffix:' + v; break; }
      } else if (rule.type === 'domain') {
        if (domains.includes(v)) { covered = 'domain:' + v; break; }
      }
    }
    if (covered) out.push({ item, covered });
  }
  return out;
}

function aiUniqueRules(rules) {
  const seen = new Set();
  const out = [];
  for (const r of rules || []) {
    if (!r || !r.type || !r.value) continue;
    const key = r.type + '\u0000' + String(r.value).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function aiMergeRules(existing, extra) {
  return aiUniqueRules([...(existing || []), ...(extra || [])]);
}

const AI_SOURCE_TYPE_LABELS = {
  'router-firewall-community': '路由器 / 防火墙社区',
  'software-official-community': '软件官方社区 / 论坛',
  'rule-list': '规则库 / 规则集',
  'official-docs': '官方文档',
  other: '其他来源',
};
function aiSourceTypeLabel(type) {
  return AI_SOURCE_TYPE_LABELS[type] || AI_SOURCE_TYPE_LABELS.other;
}
function aiSourceTypeBadge(type) {
  return `<span class="badge">${esc(aiSourceTypeLabel(type))}</span>`;
}
function aiSourceBlock(title, list, { withRules = false, open = false } = {}) {
  if (!list?.length) return '';
  const items = list.map((s) => {
    const rules = withRules && (s.rules || []).length
      ? `<div class="ai-rule-list" style="margin-top:6px">${s.rules.map((r) => `<span class="ai-rule">${esc(r)}</span>`).join('')}</div>`
      : '';
    return `<li>${aiSourceTypeBadge(s.sourceType)} <a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title || s.url)}</a>${rules}</li>`;
  }).join('');
  return `<details class="ai-sources"${open ? ' open' : ''}><summary>${esc(title)}（${list.length}）</summary><ol>${items}</ol></details>`;
}

function aiSelectedRules() {
  const r = S.aiResult;
  const f = S.aiForm;
  if (!r || !f) return [];
  const rules = [];
  if (f.useDomains) for (const v of r.domains || []) rules.push({ type: 'domain', value: v });
  if (f.useSuffixes) for (const v of r.domainSuffixes || []) rules.push({ type: 'domainSuffix', value: v });
  if (f.useIpv4) for (const v of r.ipv4 || []) rules.push({ type: 'ipCidr', value: v });
  if (f.useIpv6) for (const v of r.ipv6 || []) rules.push({ type: 'ipCidr', value: v });
  return aiUniqueRules(rules);
}

function renderAiSearch() {
  let html = `<div class="card">
    <h2>域名 / IP / IPv6 AI 智能查询</h2>
    <p class="hint">输入应用名、网站名、域名、IPv4 或 IPv6；面板会调用本机 DSH AI 联网检索官方域名 / IP / IPv6。查询会消耗本机 DSH 的模型额度，结果仅供参考；只生成建议，不会自动修改路由。</p>
    <p class="hint">检索优先级：路由器 / 防火墙官方社区与规则库 → 软件官方社区 / 论坛 → 官方文档 → 其他可信来源；会重点查找拦截 / 放通 / 白名单 / 黑名单规则数据。</p>
    <div class="toolbar ai-toolbar">
      <input id="ai-query" type="search" placeholder="例如：腾讯视频、v.qq.com、2408:..." value="${esc(S.aiQuery || '')}" ${S.aiLoading ? 'disabled' : ''} autocomplete="off">
      <button class="btn primary" data-action="ai-search" ${S.aiLoading ? 'disabled' : ''}>${S.aiLoading ? 'AI 查询中…' : 'AI 查询'}</button>
    </div>
    <p class="hint">由本机 DSH headless agent 联网执行，会检索路由器 / 防火墙与软件官方社区规则，通常 1–3 分钟（最长 4 分钟）。应用结果后仍需点击顶部“应用更改”才写入 OpenBox。</p>
  </div>`;
  if (S.aiLoading) {
    html += `<div class="card"><div class="ai-wait"><span class="spinner"></span><div><strong>正在查询：${esc(S.aiQuery || '')}</strong><p class="hint" id="ai-wait">AI 正在联网检索，已等待 0 秒…</p></div></div></div>`;
    return html;
  }
  if (S.aiError) html += `<div class="card"><div class="error">${esc(S.aiError)}</div></div>`;
  if (!S.aiResult) {
    html += `<div class="card"><div class="empty">还没有查询结果。输入应用 / 网站名称或域名 / IP，点击“AI 查询”。</div></div>`;
    return html;
  }
  const r = S.aiResult;
  if (!S.aiForm) S.aiForm = aiDefaultForm(r);
  const f = S.aiForm;
  const regionLabel = r.region === 'domestic' ? '国内' : r.region === 'foreign' ? '国外' : '区域未知';
  const exact = aiFindExactItem(f.name || r.name);
  const coverage = aiCoverage(r);
  const hasDomainRules = Boolean((r.domains || []).length || (r.domainSuffixes || []).length);
  const warnings = (r.warnings || []).map((x) => `<div class="hint">• ${esc(x)}</div>`).join('');
  const ruleSources = aiSourceBlock(
    '优先规则来源（路由器 / 防火墙与软件官方社区）',
    r.ruleSources || [],
    { withRules: true, open: true },
  );
  const sources = aiSourceBlock('来源', r.sources || []);
  const group = (key, stateKey, label, items) => {
    if (!items?.length) return '';
    return `<div class="ai-rule-group">
      <label class="check"><input type="checkbox" id="ai-use-${key}" ${f[stateKey] ? 'checked' : ''}> <strong>${label}</strong> <span class="muted">${items.length} 条</span></label>
      <div class="ai-rule-list">${items.map((v) => `<span class="ai-rule">${esc(v)}</span>`).join('')}</div>
    </div>`;
  };
  html += `<div class="card ai-result">
    <div class="between">
      <div><h2>AI 结果：${esc(r.name)}</h2><p class="hint">${esc(r.summary || '')}</p></div>
      <span class="badge">${esc(regionLabel)} · ${esc(categoryName(f.categoryId))}</span>
    </div>
    ${warnings}
    ${r.notes ? `<p class="hint">${esc(r.notes)}</p>` : ''}
    <div class="form-grid" style="margin-top:12px">
      <label>应用名称 <input id="ai-name" maxlength="80" value="${esc(f.name || '')}" autocomplete="off"></label>
      <label>加入分类 <select id="ai-category">${buildCategorySelect(f.categoryId || '')}</select></label>
      <div class="field wide"><span class="field-label">分流策略（应用目标）</span>${targetPickerHtml({ id: 'ai-target', value: f.target || aiDefaultTarget(r), context: 'ai', note: true })}</div>
    </div>
    ${exact ? `<p class="hint">同名应用已存在：<strong>${esc(exact.name)}</strong>。直接保存会更新该条目并合并规则。</p>` : ''}
    ${coverage.length ? `<p class="hint">已有应用覆盖部分规则：${coverage.slice(0, 3).map((c) => `${esc(c.item.name)}（${esc(c.covered)}）`).join('、')}${coverage.length > 3 ? ` 等 ${coverage.length} 个` : ''}。新条目使用“显式应用”权级的层内优先级 1，会更具体地覆盖这些域名。</p>` : ''}
    <div class="section-head"><h3>选择要写入的规则</h3><span class="hint">默认勾选域名 / 后缀，IP 组可按需勾选</span></div>
    ${group('domains', 'useDomains', '精确域名', r.domains)}
    ${group('suffixes', 'useSuffixes', '域名后缀', r.domainSuffixes)}
    ${group('ipv4', 'useIpv4', 'IPv4 / CIDR', r.ipv4)}
    ${group('ipv6', 'useIpv6', 'IPv6 / CIDR', r.ipv6)}
    ${hasDomainRules && ((r.ipv4 || []).length || (r.ipv6 || []).length) ? '<p class="hint">IPv4 / IPv6 多数来自共享 CDN，默认不勾选；确认需要时请勾选后再保存，避免影响其他站点。</p>' : ''}
    <div class="toolbar ai-buttons">
      <button class="btn primary" data-action="ai-save" data-mode="library">一键加入软件库</button>
      <button class="btn primary" data-action="ai-save" data-mode="global">一键全局分流（所有设备）</button>
      <button class="btn" data-action="ai-save" data-mode="edit">编辑后加入</button>
    </div>
    <p class="hint">“一键加入软件库”使用当前勾选的规则和目标，保留已有设备单独策略；“一键全局分流”会让所有设备都走当前目标（覆盖设备单独策略 / 应用例外）。</p>
    ${ruleSources}
    ${sources}
  </div>`;
  return html;
}

async function aiWaitJob(id) {
  const t0 = Date.now();
  for (let i = 0; i < 240; i++) {
    const st = await api('/api/ai/search/' + encodeURIComponent(id));
    if (st.status === 'done') return st.result;
    if (st.status === 'error') {
      const e = new Error(st.error?.message || 'AI 查询失败');
      e.code = st.error?.code;
      throw e;
    }
    const wait = document.getElementById('ai-wait');
    if (wait) wait.textContent = `AI 正在联网检索，已等待 ${Math.round((Date.now() - t0) / 1000)} 秒…`;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('AI 查询等待超时');
}

async function aiStartSearch() {
  if (S.aiLoading) return;
  const q = String($('#ai-query')?.value || S.aiQuery || '').trim();
  if (!q) return toast('请输入要查询的应用、网站、域名或 IP', 'error');
  S.aiQuery = q;
  S.aiLoading = true;
  S.aiError = '';
  S.aiResult = null;
  S.aiForm = null;
  S.aiJobId = '';
  render();
  try {
    const started = await api('/api/ai/search', 'POST', { query: q });
    S.aiJobId = started.jobId;
    const result = await aiWaitJob(started.jobId);
    S.aiResult = result;
    S.aiForm = aiDefaultForm(result);
    S.aiError = '';
  } catch (e) {
    if (!e.unauthorized) S.aiError = e.message || String(e);
  } finally {
    S.aiLoading = false;
    S.aiJobId = '';
    render();
  }
}

async function aiSaveToLibrary(mode) {
  if (!S.aiResult) return;
  const r = S.aiResult;
  const f = S.aiForm || aiDefaultForm(r);
  const selected = aiSelectedRules();
  if (!selected.length) return toast('请至少勾选一组规则', 'error');
  const name = String($('#ai-name')?.value ?? f.name ?? r.name ?? '').trim().slice(0, 80);
  if (!name) return toast('请填写应用名称', 'error');
  const categoryId = String($('#ai-category')?.value ?? f.categoryId ?? '');
  const targetValue = String($('#ai-target')?.value ?? f.target ?? aiDefaultTarget(r));
  const target = parseTarget(targetValue);
  const existing = aiFindExactItem(name);
  const existingPriority = existing && Number.isFinite(Number(existing.priority)) ? Number(existing.priority) : 100;
  const mergedRules = existing ? aiMergeRules(existing.rules, selected) : selected;

  if (mode === 'edit') {
    const synthetic = existing ? {
      ...existing,
      name,
      category_id: categoryId,
      icon: existing.icon || '🤖',
      description: existing.description || String(r.summary || '').slice(0, 300),
      priority: Math.min(existingPriority, 1),
      enabled: true,
      force_global: existing.force_global ? 1 : 0,
      rules: mergedRules,
      ...target,
    } : null;
    const prefill = {
      name,
      category_id: categoryId,
      icon: '🤖',
      description: String(r.summary || '').slice(0, 300),
      favorite: existing?.favorite ? true : false,
      force_global: existing?.force_global ? true : false,
      rules: mergedRules,
      target: targetValue,
    };
    openItemModal(synthetic, prefill);
    return;
  }

  const forceGlobal = mode === 'global';
  const body = {
    name,
    category_id: categoryId,
    kind: existing?.kind || 'app',
    icon: existing?.icon || '🤖',
    description: existing?.description || String(r.summary || '').slice(0, 300),
    priority: existing ? Math.min(existingPriority, 1) : 1,
    enabled: true,
    favorite: existing?.favorite ? true : false,
    force_global: forceGlobal,
    ...target,
    rules: mergedRules,
  };
  try {
    if (existing) await api('/api/items/' + encodeURIComponent(existing.id), 'PUT', body);
    else await api('/api/items', 'POST', body);
    toast(forceGlobal ? '已保存并设为全局分流（所有设备），记得点击应用更改' : '已加入软件库，记得点击应用更改');
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('保存 AI 结果失败：' + e.message, 'error');
  }
}

const MAX_UNKNOWN_ROWS = 5000;

function sortState(scope) {
  if (scope === 'unknown') return S.unknownSort;
  if (scope === 'devices') return S.deviceSort;
  if (scope === 'live') return S.liveSort;
  return S.connSort;
}
function isDescSortKey(key) {
  return ['bytes', 'conns', 'duration', 'start', 'end', 'lastSeen', 'lastStart',
    'activeConns', 'sessions', 'activeDuration', 'online'].includes(key);
}
function sortButton(scope, key, label) {
  const st = sortState(scope);
  const active = st.key === key;
  const arrow = active ? (st.dir === 'asc' ? '▲' : '▼') : '↕';
  return `<button type="button" class="th-sort${active ? ' active' : ''}" data-action="sort" data-scope="${scope}" data-key="${key}" title="点击切换排序">${esc(label)}<span class="sort-arrow">${arrow}</span></button>`;
}
function sortRowsBy(rows, scope, valueFn) {
  const st = sortState(scope);
  const dir = st.dir === 'asc' ? 1 : -1;
  const isEmpty = (v) => v === null || v === undefined || v === '';
  rows.sort((x, y) => {
    const a = valueFn(x);
    const b = valueFn(y);
    if (isEmpty(a) || isEmpty(b)) {
      if (isEmpty(a) !== isEmpty(b)) return isEmpty(a) ? 1 : -1;
    } else if (typeof a === 'number' && typeof b === 'number') {
      if (a !== b) return (a - b) * dir;
    } else {
      const c = String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
      if (c) return c * dir;
    }
    return 0;
  });
  return rows;
}
function renderDeviceIps(dv) {
  const v4 = deviceIpv4Text(dv);
  const v6 = deviceIpv6Text(dv);
  return `<div class="ip-stack">
    <div><span class="ip-label">IPv4</span><span class="mono">${esc(v4 || '—')}</span></div>
    <div><span class="ip-label">IPv6</span><span class="mono">${esc(v6 || '—')}</span></div>
    <div><span class="ip-label">MAC</span><span class="mono">${esc(dv.mac || '—')}</span></div>
  </div>`;
}
function renderHostLines(dv, limit = 0) {
  const allHosts = dv.hosts || [];
  const hosts = limit ? allHosts.slice(0, limit) : allHosts;
  if (!hosts.length) return '<div class="muted small">—</div>';
  const lines = hosts.map((x) => {
    const unknown = !(x.match && x.match.matched);
    return `<div class="host-line">
      <div class="host-main"><span class="mono">${esc(x.host)}</span> ${matchBadge(x.match)}</div>
      <div class="host-meta"><span class="muted small">${fmtBytes(x.bytes)} · ${x.conns || 0} 连接 · 最近 ${esc(fmtTime(x.latestStartAt || x.lastSeenAt || x.lastBucketAt))} · ${esc(fmtDuration(x.activeDurationMs || x.longestDurationMs))}</span>
        <span class="host-actions">${lookupButton(x.host)}${unknown ? `<button class="btn tiny" data-action="add-host" data-host="${esc(x.host)}" data-domain="${esc(x.suggestedDomain || '')}">加入库</button>` : ''}</span>
      </div>
    </div>`;
  }).join('');
  const total = dv.hostCount || allHosts.length;
  const more = total > hosts.length
    ? `<div class="host-more">共 ${total} 个访问目标，按流量显示前 ${hosts.length} 条</div>`
    : '';
  return `<div class="host-list">${lines}${more}</div>`;
}
function buildUnknownRows(d) {
  const devByKey = new Map((d.devices || []).map((x) => [x.key, x]));
  const rows = (d.unknownHosts || []).map((h) => {
    const devs = (h.devices || []).map((k) => devByKey.get(k)).filter(Boolean);
    let primary = null;
    let bestBytes = -1;
    for (const dv of devs) {
      const rec = (dv.hosts || []).find((x) => x.host === h.host);
      const bytes = rec?.bytes ?? 0;
      if (bytes > bestBytes) { bestBytes = bytes; primary = dv; }
    }
    if (!primary) primary = devs[0] || null;
    return {
      ...h,
      _devs: devs,
      _hostSort: String(h.host || '').toLowerCase(),
      _deviceNameSort: deviceLabel(primary).toLowerCase(),
      _ipv4Sort: deviceIpv4Text(primary).split(',')[0].trim().toLowerCase(),
      _ipv6Sort: deviceIpv6Sort(primary).toLowerCase(),
      _filter: [
        h.host, deviceLabel(primary), deviceIpv4Text(primary), deviceIpv6Text(primary),
        fmtTime(h.latestStartAt), fmtTime(h.lastSeenAt), fmtTime(h.lastBucketAt),
        fmtDuration(h.activeDurationMs || h.longestDurationMs),
        fmtBytes(h.bytes), h.bytes, h.conns, h.activeConns,
      ].filter(Boolean).join(' ').toLowerCase(),
    };
  });
  return sortRowsBy(rows, 'unknown', (r) => {
    switch (S.unknownSort.key) {
      case 'host': return r._hostSort;
      case 'deviceName': return r._deviceNameSort;
      case 'ipv4': return ipv4Value(r._ipv4Sort) ?? null;
      case 'ipv6': return r._ipv6Sort || null;
      case 'conns': return Number(r.conns) || 0;
      case 'lastSeen': return timeValue(r.lastSeenAt) || timeValue(r.lastBucketAt);
      case 'lastStart': return timeValue(r.latestStartAt) || timeValue(r.lastSeenAt) || timeValue(r.lastBucketAt);
      case 'duration': return Number(r.activeDurationMs) || Number(r.longestDurationMs) || 0;
      case 'activeConns': return Number(r.activeConns) || 0;
      case 'sessions': return Number(r.sessionCount) || 0;
      default: return Number(r.bytes) || 0;
    }
  });
}
function buildConnRows(d) {
  const rows = [];
  for (const dv of d.devices || []) {
    for (const h of dv.hosts || []) {
      if (!h.bytes && !h.conns) continue;
      rows.push({
        device: dv,
        host: h.host,
        match: h.match || {},
        bytes: Number(h.bytes) || 0,
        conns: Number(h.conns) || 0,
        suggestedDomain: h.suggestedDomain || '',
        lastBucketAt: h.lastBucketAt || null,
        latestStartAt: h.latestStartAt || null,
        lastSeenAt: h.lastSeenAt || null,
        activeConns: Number(h.activeConns) || 0,
        sessionCount: Number(h.sessionCount) || 0,
        activeDurationMs: Number(h.activeDurationMs) || 0,
        longestDurationMs: Number(h.longestDurationMs) || 0,
        _hostSort: String(h.host || '').toLowerCase(),
        _deviceNameSort: deviceLabel(dv).toLowerCase(),
        _ipv4Sort: deviceIpv4Text(dv).split(',')[0].trim().toLowerCase(),
        _ipv6Sort: deviceIpv6Sort(dv).toLowerCase(),
        _filter: [
          deviceLabel(dv), deviceIpv4Text(dv), deviceIpv6Text(dv), h.host,
          fmtTime(h.latestStartAt), fmtTime(h.lastSeenAt), fmtTime(h.lastBucketAt),
          fmtDuration(h.activeDurationMs || h.longestDurationMs),
          fmtBytes(h.bytes), h.bytes, h.conns, h.activeConns,
        ].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  return sortRowsBy(rows, 'conns', (r) => {
    switch (S.connSort.key) {
      case 'host': return r._hostSort;
      case 'deviceName': return r._deviceNameSort;
      case 'ipv4': return ipv4Value(r._ipv4Sort) ?? null;
      case 'ipv6': return r._ipv6Sort || null;
      case 'conns': return r.conns;
      case 'lastSeen': return timeValue(r.lastSeenAt) || timeValue(r.lastBucketAt);
      case 'lastStart': return timeValue(r.latestStartAt) || timeValue(r.lastSeenAt) || timeValue(r.lastBucketAt);
      case 'duration': return r.activeDurationMs || r.longestDurationMs || 0;
      case 'activeConns': return r.activeConns;
      case 'sessions': return r.sessionCount;
      default: return r.bytes;
    }
  });
}
function discoveryDeviceByIp(ip) {
  const s = String(ip || '');
  if (!s) return null;
  return (S.discovery?.devices || []).find((d) => d.ip === s || (d.ipv4s || []).includes(s)) || null;
}
function liveRowDevice(r) {
  const dv = discoveryDeviceByIp(r.sourceIp);
  if (dv) return dv;
  return {
    name: r.deviceName || r.sourceIp || '—',
    ip: r.sourceIp || '',
    ipv4s: r.sourceIp ? [r.sourceIp] : [],
    ipv6s: [],
  };
}
function buildLiveRows(rows, scope) {
  const mapped = (rows || []).map((r) => {
    const dv = liveRowDevice(r);
    return {
      ...r,
      _device: dv,
      _deviceNameSort: deviceLabel(dv).toLowerCase(),
      _ipv4Sort: (deviceIpv4Text(dv) || r.sourceIp || '').split(',')[0].trim().toLowerCase(),
      _ipv6Sort: deviceIpv6Text(dv).toLowerCase(),
      _hostSort: String(r.host || r.destinationIp || '').toLowerCase(),
      _startSort: timeValue(r.startAt),
      _endSort: timeValue(r.closedAt) || (r.active ? Date.now() : 0),
      _lastSeenSort: timeValue(r.lastSeenAt),
      _chainSort: (r.chains || []).join(' > ').toLowerCase(),
      _ruleSort: String(r.rule || '').toLowerCase(),
      _filter: [
        deviceLabel(dv), deviceIpv4Text(dv), deviceIpv6Text(dv),
        r.deviceName, r.sourceIp, r.host, r.destinationIp,
        (r.chains || []).join(' '), r.rule,
        fmtTime(r.startAt), fmtTime(r.lastSeenAt), fmtTime(r.closedAt),
        fmtDuration(r.durationMs),
        fmtBytes(r.bytes), r.bytes, r.upload, r.download, r.network,
      ].filter(Boolean).join(' ').toLowerCase(),
    };
  });
  const st = sortState(scope);
  return sortRowsBy(mapped, scope, (r) => {
    switch (st.key) {
      case 'deviceName': return r._deviceNameSort;
      case 'ipv4': return ipv4Value(r._ipv4Sort) ?? null;
      case 'ipv6': return r._ipv6Sort || null;
      case 'host': return r._hostSort;
      case 'start': return r._startSort;
      case 'end': return r._endSort;
      case 'lastSeen': return r._lastSeenSort;
      case 'duration': return Number(r.durationMs) || 0;
      case 'bytes': return Number(r.bytes) || 0;
      case 'chain': return r._chainSort;
      case 'rule': return r._ruleSort;
      case 'active': return r.active ? 1 : 0;
      default: return r._startSort;
    }
  });
}
function discoveryCounts(d) {
  const known = Math.max(0, (d.hostCount || 0) - (d.unknownHostCount || 0));
  return `设备 ${(d.devices || []).length} 台 · 主机 ${d.hostCount || 0} 个 · 已识别 ${known} · 未识别 ${d.unknownHostCount || 0}` +
    `${d.trafficError ? ' · ' + esc(d.trafficError) : ''}`;
}
function discoveryIsCleared() {
  return Boolean(S.discovery?.clearedAt);
}
function discoveryRefreshButton() {
  const cleared = discoveryIsCleared();
  const label = S.loadingDiscovery ? '统计中…' : (cleared ? '恢复并重新统计' : '重新统计');
  const title = cleared
    ? '当前只显示清空后的数据；点击恢复完整统计窗口并重新统计'
    : '只重新读取流量分桶统计，不重建识别库';
  return `<button class="btn" data-action="load-discovery" data-refresh="1" data-restore="${cleared ? '1' : '0'}" ${S.loadingDiscovery || S.discoveryPolling ? 'disabled' : ''} title="${title}">${label}</button>`;
}
function discoveryAutoButton() {
  return `<button class="btn small ${S.discoveryAuto ? 'primary' : ''}" data-action="toggle-discovery-auto" ${S.loadingDiscovery ? 'disabled' : ''} title="每 5 秒自动读取并刷新当前活动连接与统计（仅发现页）">实时：${S.discoveryAuto ? '开' : '关'}</button>`;
}
function renderConnTable(d, hours, maxHeight = '', scope = 'week') {
  const allRows = buildConnRows(d);
  const total = allRows.length;
  const limit = Number(S.connLimits?.[scope] ?? 0);
  const rows = limit > 0 ? allRows.slice(0, limit) : allRows;
  const windowLabel = hours >= 168 ? '最近一周（7×24 小时）' : `最近 ${hours} 小时`;
  let html = connectionFilterBar(scope, '筛选最近一周：设备 / IP / 域名 / 连接时间 / 时长 / 流量', total, rows.length);
  if (!total) return html + `<div class="empty" style="margin-top:10px">${windowLabel}没有连接记录</div>`;
  const style = `${maxHeight ? `max-height:${maxHeight};` : ''}`;
  html += `<div class="table-wrap conn-table-wrap" style="${style}"><table class="conn-table"><thead><tr>
    <th>${sortButton('conns', 'deviceName', '设备')} <span class="th-sep">/</span> ${sortButton('conns', 'ipv4', 'IP')}</th>
    <th>${sortButton('conns', 'host', '访问目标')}</th>
    <th>${sortButton('conns', 'conns', '连接')}</th>
    <th>${sortButton('conns', 'lastStart', '最近连接')} <span class="th-sep">/</span> ${sortButton('conns', 'lastSeen', '最后活动')}</th>
    <th>${sortButton('conns', 'duration', '时长')}</th>
    <th>${sortButton('conns', 'bytes', '流量')}</th>
    <th>操作</th>
  </tr></thead><tbody>`;
  for (const r of rows) {
    const unknown = !(r.match && r.match.matched);
    const connAt = r.latestStartAt || r.lastSeenAt || r.lastBucketAt;
    const dur = r.activeDurationMs || r.longestDurationMs;
    html += `<tr data-s-filter-scope="${esc(scope)}" data-s-filter="${esc(r._filter)}">
      <td>
        <div class="conn-cell">
          <div><strong>${esc(deviceLabel(r.device))}</strong>${r.device.online ? ' <span class="badge ok">在线</span>' : ''}</div>
          <div class="cell-sub mono">${esc(deviceIpv4Text(r.device) || '—')}${deviceIpv6Text(r.device) ? ` · ${esc(deviceIpv6Text(r.device))}` : ''}</div>
        </div>
      </td>
      <td>
        <div class="conn-cell">
          <div class="mono conn-target">${esc(r.host)}</div>
          <div>${matchBadge(r.match)}</div>
        </div>
      </td>
      <td><span class="conn-count-value">${r.conns}</span>${r.activeConns ? ` <span class="badge ok">当前 ${r.activeConns}</span>` : ''}</td>
      <td>
        <div class="conn-cell">
          <div class="mono">${esc(fmtTime(connAt))}</div>
          ${r.latestStartAt
            ? (r.lastSeenAt && r.lastSeenAt !== r.latestStartAt ? `<div class="cell-sub">最后活动 ${esc(fmtTime(r.lastSeenAt))}</div>` : '')
            : '<div class="cell-sub">统计时段</div>'}
        </div>
      </td>
      <td>${dur ? esc(fmtDuration(dur)) : '—'}${r.sessionCount ? `<div class="cell-sub">采样 ${r.sessionCount}</div>` : ''}</td>
      <td>${fmtBytes(r.bytes)}</td>
      <td><div class="row conn-actions">${lookupButton(r.host)}${unknown ? `<button class="btn tiny" data-action="add-host" data-host="${esc(r.host)}" data-domain="${esc(r.suggestedDomain || '')}">加入库</button>` : ''}</div></td>
    </tr>`;
  }
  html += `</tbody></table></div>`;
  if (limit && total > rows.length) html += `<p class="hint">当前只显示前 ${rows.length} 条（共 ${total} 条），可在上方把“显示”改为“全部”。</p>`;
  html += `<p class="hint">按最近一周（7×24 小时）的设备—访问目标聚合；每台设备最多展示流量最高的 500 个目标。连接数/流量来自 OpenBox 的流量小时桶（窗口内全部连接）；最近连接/时长来自本面板每 5 秒采样的连接会话，未采样到的旧记录显示“统计时段”。采样会话保留 30 天，可在设备卡片的“最近访问（30天）”查看。DNS/PTR 关联查询可点“关联 IP / 反查域名”。</p>`;
  return html;
}

function renderDiscoveryLive() {
  const l = S.discoveryLive;
  if (!l) {
    return `<div class="card"><div class="between"><div><h2>当前活动连接 <span class="badge">每 5 秒采样</span></h2><p class="muted small">正在等待首次 5 秒采样…</p></div></div></div>`;
  }
  const allActive = buildLiveRows(l.connections || [], 'live');
  const totalActive = allActive.length;
  const limit = Number(S.connLimits?.live ?? 0);
  const active = limit > 0 ? allActive.slice(0, limit) : allActive;
  const sampleAt = l.sampleAt || l.at;
  const refresh = `<button class="btn small" data-action="load-discovery" data-refresh="1" data-restore="${discoveryIsCleared() ? '1' : '0'}" ${S.loadingDiscovery || S.discoveryPolling ? 'disabled' : ''} title="重新读取流量与当前活动连接">刷新</button>`;
  let html = `<div class="card" id="live-connections"><div class="between"><div><h2>当前活动连接 <span class="badge">每 5 秒采样</span></h2><p class="muted small">采样于 ${esc(fmtTime(sampleAt))} · 当前活动 ${totalActive} 条 · 采样间隔 ${Number(l.intervalMs) ? (Number(l.intervalMs) / 1000) + ' 秒' : '—'}</p></div><div class="row">${discoveryAutoButton()}${refresh}</div></div>`;
  if (l.lastError) html += `<div class="banner" style="margin-top:10px">实时采样异常：${esc(l.lastError)}</div>`;
  html += connectionFilterBar('live', '筛选当前活动连接：设备 / IP / 域名 / 链路 / 规则 / 时间', totalActive, active.length);

  if (!totalActive) {
    html += `<div class="empty">当前没有活动连接（最近采样于 ${esc(fmtTime(sampleAt))}）</div>`;
  } else {
    html += `<div class="table-wrap conn-table-wrap" style="max-height:70vh"><table class="conn-table"><thead><tr>
      <th>${sortButton('live', 'deviceName', '设备')} <span class="th-sep">/</span> ${sortButton('live', 'ipv4', 'IP')}</th>
      <th>${sortButton('live', 'host', '访问目标')}</th>
      <th>${sortButton('live', 'start', '连接')} <span class="th-sep">/</span> ${sortButton('live', 'lastSeen', '最后采样')}</th>
      <th>${sortButton('live', 'duration', '时长')}</th>
      <th>${sortButton('live', 'bytes', '流量')}</th>
      <th>${sortButton('live', 'chain', '链路')} <span class="th-sep">/</span> ${sortButton('live', 'rule', '规则')}</th>
      <th>操作</th>
    </tr></thead><tbody>`;
    for (const r of active) {
      const dv = r._device || liveRowDevice(r);
      const host = r.host || r.destinationIp || '';
      html += `<tr data-s-filter-scope="live" data-s-filter="${esc(r._filter)}">
        <td>
          <div class="conn-cell">
            <div><strong>${esc(deviceLabel(dv))}</strong>${dv.online ? ' <span class="badge ok">在线</span>' : ''}</div>
            ${r.deviceName && deviceLabel(dv) !== r.deviceName ? `<div class="cell-sub">${esc(r.deviceName)}</div>` : ''}
            <div class="cell-sub mono">${esc(deviceIpv4Text(dv) || r.sourceIp || '—')}${deviceIpv6Text(dv) ? ` · ${esc(deviceIpv6Text(dv))}` : ''}</div>
          </div>
        </td>
        <td>
          <div class="conn-cell">
            <div class="mono conn-target">${esc(host || '—')}${r.network ? ` <span class="badge">${esc(r.network)}</span>` : ''}</div>
            ${host && r.destinationIp && r.destinationIp !== host ? `<div class="cell-sub mono">${esc(r.destinationIp)}</div>` : ''}
          </div>
        </td>
        <td>
          <div class="conn-cell">
            <div class="mono">${esc(fmtTime(r.startAt))}</div>
            <div class="cell-sub">最后采样 ${esc(fmtTime(r.lastSeenAt))}</div>
          </div>
        </td>
        <td>${esc(fmtDuration(r.durationMs))}</td>
        <td>${fmtBytes(r.bytes)}<div class="cell-sub">↑ ${fmtBytes(r.upload)} · ↓ ${fmtBytes(r.download)}</div></td>
        <td>
          <div class="conn-cell">
            <div class="small">${esc((r.chains || []).join(' > ') || '—')}</div>
            <div class="cell-sub">${esc(r.rule || '—')}</div>
          </div>
        </td>
        <td>${host ? lookupButton(host) : ''}</td>
      </tr>`;
    }
    html += `</tbody></table></div>`;
    if (limit && totalActive > active.length) html += `<p class="hint">当前只显示前 ${active.length} 条（共 ${totalActive} 条），可在上方把“显示”改为“全部”。</p>`;
    html += `<p class="hint">连接时间来自 OpenBox 内核实时的 connection start；时长按当前采样时间计算；最后采样是最近一次 5 秒采样的时间戳。</p>`;
  }

  html += `</div>`;
  return html;
}

function renderDeviceAccessSection(devices) {
  const devRows = sortRowsBy([...devices], 'devices', (dv) => {
    switch (S.deviceSort.key) {
      case 'deviceName': return deviceLabel(dv).toLowerCase();
      case 'ipv4': return ipv4Value(deviceIpv4Text(dv).split(',')[0].trim()) ?? null;
      case 'ipv6': return deviceIpv6Sort(dv).toLowerCase() || null;
      case 'conns': return Number(dv.conns) || 0;
      case 'lastSeen': return timeValue(dv.lastSeenAt) || timeValue(dv.lastBucketAt);
      case 'lastStart': return timeValue(dv.latestStartAt) || timeValue(dv.lastSeenAt) || timeValue(dv.lastBucketAt);
      case 'duration': return Number(dv.activeDurationMs) || Number(dv.longestDurationMs) || 0;
      case 'activeConns': return Number(dv.activeConns) || 0;
      case 'sessions': return Number(dv.sessionCount) || 0;
      default: return Number(dv.bytes) || 0;
    }
  });
  let html = `<div class="card" id="device-access-card"><div class="between"><div><h2>设备与主要访问</h2>
    <p class="muted small">按设备查看流量摘要、近 7 天主要访问；点击“最近访问（30天）”可查看该设备的全部采样连接会话。</p></div>
    <div class="row" style="gap:10px;flex-wrap:wrap"><span class="muted small">排序</span>
      ${sortButton('devices', 'bytes', '流量')}${sortButton('devices', 'conns', '连接')}${sortButton('devices', 'lastStart', '最近')}${sortButton('devices', 'deviceName', '名称')}
    </div></div>`;
  html += discoveryFilterBar('devices', '筛选设备：设备名称 / IPv4 / IPv6 / MAC / 访问域名');
  if (!devRows.length) {
    html += `<div class="empty">没有设备数据</div></div>`;
    return html;
  }
  html += `<div class="device-access-grid">`;
  for (const dv of devRows) {
    const c = deviceExceptionCounts(dv);
    const groupPolicyCount = (dv.groupPolicies || []).length;
    const itemPolicyCount = (dv.itemPolicies || []).length;
    const basePolicy = devicePolicyLabel(dv.policy);
    const nodes = (dv.nodes || []).slice(0, 3).map((x) => `${esc(x.node)} <span class="muted">(${fmtBytes(x.bytes)})</span>`).join(' · ') || '—';
    const connAt = dv.latestStartAt || dv.lastSeenAt || dv.lastBucketAt;
    const dur = dv.activeDurationMs || dv.longestDurationMs;
    const hostCount = dv.hostCount ?? (dv.hosts || []).length;
    const filter = [
      deviceLabel(dv), deviceIpv4Text(dv), deviceIpv6Text(dv), dv.mac,
      basePolicy,
      ...(dv.hosts || []).map((h) => h.host),
      ...(dv.groupPolicies || []).map((p) => categoryName(p.category_id)),
      ...(dv.itemPolicies || []).map((p) => ((S.catalog?.items || []).find((it) => it.id === p.item_id)?.name || p.item_id)),
    ].filter(Boolean).join(' ').toLowerCase();
    html += `<div class="device-access-card" data-s-filter-scope="devices" data-s-filter="${esc(filter)}">
      <div class="device-access-head">
        <div class="device-access-title">
          <strong>${esc(deviceLabel(dv))}</strong>${dv.online ? ' <span class="badge ok">在线</span>' : ' <span class="badge">离线</span>'}${dv.managedOnly ? ' <span class="badge">无流量记录</span>' : ''}
          <div class="small muted mono">${esc(deviceIpv4Text(dv) || '—')}${deviceIpv6Text(dv) ? ` · ${esc(deviceIpv6Text(dv))}` : ''}</div>
          ${dv.mac ? `<div class="small muted mono">MAC ${esc(dv.mac)}</div>` : ''}
        </div>
        <div class="row">
          <button class="btn tiny" data-action="rename-device" data-key="${esc(dv.key)}">✏️ 改名</button>
          <button class="btn small" data-action="edit-device-policy" data-key="${esc(dv.key)}">设置策略</button>
        </div>
      </div>
      <div class="device-access-kpis">
        <div class="kpi"><span>近7天流量</span><strong>${fmtBytes(dv.bytes)}</strong></div>
        <div class="kpi"><span>近7天连接</span><strong>${dv.conns || 0}</strong></div>
        <div class="kpi"><span>当前活动</span><strong>${dv.activeConns || 0}</strong></div>
        <div class="kpi"><span>最近活动</span><strong>${esc(fmtTime(connAt))}</strong></div>
        <div class="kpi"><span>最长采样时长</span><strong>${dur ? esc(fmtDuration(dur)) : '—'}</strong></div>
        <div class="kpi"><span>7天采样会话</span><strong>${dv.sessionCount || 0}</strong></div>
      </div>
      <div class="device-access-meta small muted">${hostCount} 个访问目标 · 未识别 ${dv.unknownHostCount ?? 0} · 节点 ${nodes}</div>
      <div class="device-access-policy"><span class="badge accent">基础：${esc(basePolicy)}</span>
        ${c.total ? `<span class="muted small">可选例外 ${c.total} 个（组 ${c.groups} / 应用 ${c.items}）</span>` : '<span class="muted small">未设置可选例外</span>'}</div>
      <div class="device-access-main">
        <div class="between"><div><strong>主要访问（近 7 天）</strong>
          <div class="small muted">按近一周流量排序，最多显示前 3 条；完整聚合见上方“最近一周连接”</div></div>
          <button class="btn small primary" data-action="open-access" data-key="${esc(dv.key)}" data-ip="${esc(dv.ip || '')}" data-name="${esc(deviceLabel(dv))}">最近访问（30天）</button></div>
        ${renderHostLines(dv, 3)}
      </div>
    </div>`;
  }
  html += `</div>`;
  html += `<p class="hint">卡片流量与主要访问来自 OpenBox 最近一周流量统计；点击“最近访问（30天）”来自本面板每 5 秒采样的连接会话（保留 30 天），可查看该设备全部采样会话。短于采样间隔的连接可能不会单独呈现。未识别域名 / IP 可点“加入库”或“关联查询”。</p></div>`;
  return html;
}

function renderRangeWeek() {
  const d = S.discovery;
  const devices = d.devices || [];
  const unknown = d.unknownHosts || [];
  const fallbackBadge = `未匹配：按 OpenBox 原有策略${S.state?.pending ? '（待应用）' : ''}`;
  const refresh = discoveryRefreshButton();
  const clear = `<button class="btn danger" data-action="discovery-clear" ${S.loadingDiscovery ? 'disabled' : ''} title="只清空本面板的统计视图，不删除 OpenBox 原始流量数据">一键清空</button>`;
  const restore = d.clearedAt
    ? `<button class="btn small" data-action="discovery-restore" ${S.loadingDiscovery ? 'disabled' : ''}>恢复统计</button>`
    : '';
  const rebuild = `<button class="btn ghost small" data-action="rebuild-index" ${S.loadingDiscovery ? 'disabled' : ''} title="重建 GeoSite / 策略规则识别索引（较慢）">重建识别库</button>`;
  const autoBadge = `<span class="badge ${S.discoveryAuto ? 'ok' : 'warn'}">自动更新${S.discoveryAuto ? '开' : '关'}</span>`;
  let html = `<div class="card" id="recent-week-connections"><div class="between"><div><h2>最近一周连接 <span class="badge accent">7×24 小时</span></h2><p class="muted small">${discoveryCounts(d)}</p></div><div class="row">${autoBadge}${refresh}</div></div>`;
  html += `<div class="connection-actionbar"><span class="muted small">更多操作</span>${rebuild}${clear}${restore}<a class="btn small ghost" href="#unknown-card">未识别明细</a></div>`;
  if (S.loadingDiscovery) html += `<div class="row" style="margin-top:8px"><span class="spinner"></span><span class="muted small">正在重新汇总流量统计…</span></div>`;
  if (d.index?.warnings?.length) html += `<div class="banner" style="margin-top:12px">${d.index.warnings.slice(0, 5).map(esc).join('<br>')}</div>`;
  if (d.clearedAt) {
    const waiting = Date.parse(d.from || '') > Date.now();
    html += `<div class="banner info" style="margin-top:12px">已一键清空：本面板只统计 <strong>${esc(fmtTime(d.from))}</strong> 之后的流量${waiting ? '（等待下一整点开始重新累计）' : ''}。OpenBox 原始流量数据未删除，可点“恢复统计”还原。</div>`;
  }
  html += `<p class="hint">统计于 ${esc(fmtTime(d.statsAt || d.at))}。统计窗口为最近一周（7×24 小时 / 168 小时）：连接数/流量来自 OpenBox 流量小时桶，覆盖窗口内全部连接；5 秒连接会话采样保留 30 天，供设备卡片的“最近访问（30天）”查看。${S.discoveryAuto ? '当前活动连接与汇总每 5 秒自动更新' : '自动更新已暂停'}；重新统计只重新读取流量分桶，不重建识别库；需要重新识别规则时用“重建识别库”。</p>`;
  html += renderConnTable(d, 168, '70vh', 'week');
  html += `</div>`;

  html += renderDeviceAccessSection(devices);
  html += renderCollectionStatus(d);
  html += `<div class="card" id="unknown-card"><div class="between"><div><h2>未识别域名 / IP</h2><p class="muted small">点击表头排序：域名 / IP、设备名称、IPv4、IPv6、连接数、最近连接、时长、流量。域名可一键关联 IP，IP 可反查域名。未命中任何应用库 / 设备策略 / 自定义策略的新连接会自动归集到「未定义IP归集」或「未定义域名归集」，自动归集条目（kind=auto-collect）默认跟随 OpenBox 策略组「国内」（该组当前默认直连）且处于最低权级；归集分组内人工改过的条目按其自身权级/层内优先级生效。</p></div><span><span class="badge ok">${fallbackBadge}</span> <span class="badge">${unknown.length} 个</span></span></div>`;
  html += discoveryFilterBar('unknown', '筛选未识别：域名 / IP / 设备 / 时间 / 时长 / 流量');
  if (!unknown.length) {
    html += `<div class="empty">没有未识别的域名或 IP</div>`;
  } else {
    const rows = buildUnknownRows(d);
    const shown = rows.slice(0, MAX_UNKNOWN_ROWS);
    html += `<div class="table-wrap" style="max-height:600px"><table><thead><tr>
      <th>${sortButton('unknown', 'host', '域名 / IP')}</th>
      <th>${sortButton('unknown', 'deviceName', '设备名称')} <span class="th-sep">/</span> ${sortButton('unknown', 'ipv4', 'IPv4')} <span class="th-sep">/</span> ${sortButton('unknown', 'ipv6', 'IPv6')}</th>
      <th>${sortButton('unknown', 'conns', '连接数')}</th>
      <th>${sortButton('unknown', 'lastStart', '最近连接')} <span class="th-sep">/</span> ${sortButton('unknown', 'lastSeen', '最后活动')}</th>
      <th>${sortButton('unknown', 'duration', '时长')}</th>
      <th>${sortButton('unknown', 'bytes', '流量')}</th>
      <th>操作</th>
    </tr></thead><tbody>`;
    for (const h of shown) {
      const devHtml = h._devs.length
        ? h._devs.map((dv) => `<div class="device-mini"><strong>${esc(deviceLabel(dv))}</strong>${dv.online ? ' <span class="badge ok">在线</span>' : ''}<div class="mono small">${esc(deviceIpv4Text(dv) || '—')} · ${esc(deviceIpv6Text(dv) || '—')}</div></div>`).join('')
        : '<span class="muted">—</span>';
      const isIp = h.type === 'ip' || isIpHost(h.host);
      const connAt = h.latestStartAt || h.lastSeenAt || h.lastBucketAt;
      const dur = h.activeDurationMs || h.longestDurationMs;
      html += `<tr data-s-filter-scope="unknown" data-s-filter="${esc(h._filter)}">
        <td class="mono">${esc(h.host)} <span class="badge">${isIp ? 'IP' : '域名'}</span></td>
        <td class="small">${devHtml}</td>
        <td>${h.conns || 0}</td>
        <td class="mono">${esc(fmtTime(connAt))}${h.latestStartAt
          ? (h.lastSeenAt && h.lastSeenAt !== h.latestStartAt ? `<div class="small muted">最后活动 ${esc(fmtTime(h.lastSeenAt))}</div>` : '')
          : '<div class="small muted">统计时段</div>'}</td>
        <td>${dur ? esc(fmtDuration(dur)) : '—'}</td>
        <td>${fmtBytes(h.bytes)}</td>
        <td><div class="row">${lookupButton(h.host)}<button class="btn small" data-action="add-host" data-host="${esc(h.host)}" data-domain="${esc(h.suggestedDomain || '')}">加入库</button></div></td>
      </tr>`;
    }
    html += `</tbody></table></div>`;
    if (rows.length > shown.length) html += `<p class="hint">仅显示排序后的前 ${shown.length} 条，共 ${rows.length} 条。</p>`;
  }
  html += `</div>`;

  return html;
}

function renderCollectionStatus(d) {
  const ac = d.autoCollect || {};
  const ai = d.collectionAi || {};
  const acCats = ac.categories || {};
  const job = ai.job || null;
  const lastReport = ai.lastReport || null;
  const running = Boolean(ai.busy || (job && job.status === 'running'));
  const acEnabled = ac.enabled !== false;
  const aiEnabled = ai.enabled !== false;
  const statusText = ({ done: '完成', partial: '部分完成', error: '失败', empty: '无待处理' }[ai.lastStatus]) || ai.lastStatus || '尚未运行';
  let aiProgress = '';
  if (job && job.status === 'running') {
    const p = job.progress || {};
    aiProgress = `<div class="banner info" style="margin-top:8px">月度 AI 运行中：${esc(p.phase || '准备')}${p.selectedHosts ? ` · 批次 ${p.batchDone || 0}/${p.batches || 0}` : ''}${p.totalHosts ? ` · 目标 ${p.selectedHosts || 0}/${p.totalHosts}` : ''}</div>`;
  } else if (running) {
    aiProgress = `<div class="banner info" style="margin-top:8px">月度 AI 运行中…</div>`;
  }
  const lastLine = lastReport && lastReport.at
    ? `上次结果：${esc(fmtTime(lastReport.at))} · 处理 ${Number(lastReport.hosts || 0)}/${Number(lastReport.totalHosts || 0)} 个目标 · 修改 ${Number(lastReport.changed || 0)} · 保持 ${Number(lastReport.kept || 0)} · 低置信度 ${Number(lastReport.lowConfidence || 0)}${lastReport.aiErrors ? ` · 失败批次 ${Number(lastReport.aiErrors)}` : ''}`
    : '';
  return `<div class="card" id="collection-card"><div class="between"><div><h2>自动归集与月度 AI 策略</h2><p class="muted small">发现页的未识别 IP / 域名会自动写入对应归集分组；自动归集条目（kind=auto-collect）默认跟随 OpenBox 策略组「国内」（该组当前默认直连）且属于最低权级；每月由 AI 结合反查结果与订阅 / 节点延迟重新分配目标。归集分组内人工改过的条目按其自身权级/优先级生效。</p></div><div class="row"><span class="badge ${acEnabled ? 'ok' : 'warn'}">自动归集${acEnabled ? '开' : '关'}</span><span class="badge ${aiEnabled ? 'ok' : 'warn'}">月度 AI${aiEnabled ? '开' : '关'}</span></div></div>
    <div class="row" style="margin-top:10px;flex-wrap:wrap">
      <button class="btn tiny" data-action="collection-open" data-kind="ip">IP 归集 ${Number(acCats.ip?.count || 0)} 条</button>
      <button class="btn tiny" data-action="collection-open" data-kind="domain">域名归集 ${Number(acCats.domain?.count || 0)} 条</button>
      <span class="badge">AI 覆盖 ${Number(ai.hostCount || 0)} 个目标 / ${Number(ai.itemCount || 0)} 条目</span>
      ${ai.lastRunAt ? `<span class="badge">最近运行 ${esc(fmtTime(ai.lastRunAt))}</span>` : ''}
      ${ai.nextRunAt ? `<span class="badge accent">下次 AI ${esc(fmtTime(ai.nextRunAt))}</span>` : ''}
    </div>
    <p class="hint">自动归集最近一次：${esc(fmtTime(ac.lastRunAt))} · 新增 IP ${Number(ac.lastAddedIp || 0)} / 域名 ${Number(ac.lastAddedDomain || 0)} · 跳过 ${Number(ac.lastSkipped || 0)}${ac.lastError ? ` · 错误：${esc(ac.lastError)}` : ''}。自动归集属于最低权级（层内 priority 默认 ${Number(ac.priority || 9000)}，与跨层先后无关）；设备策略、显式应用、应用库组/聚合规则及其他应用分组均优先。</p>
    <p class="hint">月度 AI 状态：${esc(statusText)}${ai.lastError ? ` · ${esc(ai.lastError)}` : ''} · 当前可用内存 ${Number(ai.memoryMB ?? 0)} MB（低于 ${Number(ai.memoryMinMB || 200)} MB 时自动延后）${lastLine ? `<br>${lastLine}` : ''}${lastReport?.reportPath ? `<br><span class="mono small">报告：${esc(lastReport.reportPath)}</span>` : ''}。AI 只修改这些归集条目的目标，不会自动应用路由；有变更时请在顶部或概览点击“应用更改”。</p>
    ${aiProgress}
    <div class="row" style="margin-top:8px;flex-wrap:wrap">
      <button class="btn small primary" data-action="collection-run">立即归集</button>
      <button class="btn small" data-action="collection-toggle">${acEnabled ? '停用自动归集' : '启用自动归集'}</button>
      <button class="btn small primary" data-action="collection-ai-run" ${running ? 'disabled' : ''}>立即运行月度 AI</button>
      <button class="btn small" data-action="collection-ai-toggle">${aiEnabled ? '停用月度 AI' : '启用月度 AI'}</button>
    </div>
  </div>`;
}

function renderManagedDevices() {
  const managed = (S.discovery?.devices || []).filter((dv) => dv.policy);
  let html = `<div class="card" id="managed-devices-card"><div class="between"><div><h2>设备分流中心 <span class="badge accent">设备 → 局域网 IP</span></h2>
    <p class="muted small">先添加设备（局域网 IPv4）。每台设备的基础策略默认全部国内；应用库组例外、应用库例外均为可选，可留空，最多 20 个；只有勾选的例外才按其他目标分流。</p></div>
    <div class="row"><button class="btn primary" data-action="add-device-open">＋ 添加设备</button></div></div>`;
  if (!managed.length) {
    html += `<div class="empty" style="margin-top:12px">还没有添加设备。点击“添加设备”，填写设备名称和局域网 IPv4 即可开始。</div></div>`;
    return html;
  }
  html += `<div class="list" style="margin-top:12px">`;
  for (const dv of [...managed].sort((a, b) => deviceLabel(a).localeCompare(deviceLabel(b)))) {
    const c = deviceExceptionCounts(dv);
    const ips = [deviceIpv4Text(dv), deviceIpv6Text(dv)].filter(Boolean).join(' · ') || '—';
    html += `<div class="list-item">
      <div class="between"><div><strong>${esc(deviceLabel(dv))}</strong>
        ${dv.online ? '<span class="badge ok">在线</span>' : '<span class="badge">离线</span>'}
        ${dv.managedOnly ? '<span class="badge">无流量记录</span>' : ''}
        <div class="small muted mono">${esc(ips)}${dv.mac ? ` · ${esc(dv.mac)}` : ''}</div></div>
        <div class="row"><button class="btn tiny" data-action="rename-device" data-key="${esc(dv.key)}">✏️ 改名</button><button class="btn small" data-action="edit-device-policy" data-key="${esc(dv.key)}">设置设备策略</button></div>
      </div>
      <div class="device-rule-list">
        <div class="device-rule-row"><span class="muted small">① 基础</span>
          <div class="device-rule-chips"><span class="badge accent">${esc(devicePolicyLabel(dv.policy))}</span></div></div>
        <div class="device-rule-row"><span class="muted small">② 应用库组例外${c.groups ? `（${c.groups}）` : ''}</span>
          <div class="device-rule-chips">${deviceRuleChips(dv.groupPolicies, 'group')}</div></div>
        <div class="device-rule-row"><span class="muted small">③ 应用例外${c.items ? `（${c.items}）` : ''}</span>
          <div class="device-rule-chips">${deviceRuleChips(dv.itemPolicies, 'item')}</div></div>
      </div>
    </div>`;
  }
  html += `</div><p class="hint">以上实时显示每台设备当前已设置的三级规则（包含尚未应用的修改）；第二、三层留空时显示“未设置（可选）”。基础策略会覆盖该设备的应用库全局规则，可选的应用库组 / 应用例外按不同目标分流。添加 / 修改后由顶部“应用更改”写入 OpenBox。</p></div>`;
  return html;
}

function renderDiscovery() {
  if (S.loadingDiscovery && !S.discovery) return `<div class="card"><div class="row"><span class="spinner"></span> 正在统计设备访问…</div></div>`;
  if (!S.discovery) {
    return `<div class="card"><div class="between"><div><h2>设备访问发现</h2><p class="muted small">从 OpenBox 的流量统计读取最近一周（7×24 小时）的设备与域名，用于发现未收录的应用/网站。</p></div><button class="btn primary" data-action="load-discovery">开始统计</button></div></div>`;
  }
  return renderManagedDevices() + renderPrecedenceGuide() + renderDiscoveryLive() + renderRangeWeek();
}

function renderFallback() {
  const f = S.fallback;
  if (!f) {
    return `<div class="card"><div class="row"><span class="spinner"></span> 正在读取 GitHub 兜底…</div></div>`;
  }
  const gh = f.github || {};
  const results = gh.last?.results || [];
  const mirrors = gh.last?.mirrors || [];
  const hosts = gh.hosts || null;
  const pending = Boolean(S.state?.pending || S.state?.drift);
  const typeLabel = (r) => r.kind === 'merged' ? '合并' : r.kind === 'official' ? '官方 DNS' : 'hosts 源';
  const selectedName = results.find((r) => r.id === gh.selected)?.name || gh.selected || '—';
  const hostDomains = Object.entries(hosts?.domains || {}).sort((a, b) => a[0].localeCompare(b[0]));

  let html = `<div class="card"><div class="between"><div><h2>GitHub 专用兜底</h2><p class="muted small">本页仅保留 GitHub 专用兜底路由：所有终端访问 GitHub 域名后缀 / 下载资源域名时经 Github 代理组访问，DNS 由 OpenBox dns-proxy 远程解析（可在 OpenBox 面板的 Github 组切换代理/直连）。通用“总兜底”配置和应用已删除；未命中应用库/设备策略的流量直接按 OpenBox 原有规则处理。修改后需要点击“应用路由更改”写入 OpenBox（会重启内核约 5–10 秒）。</p></div><div class="row">${pending ? `<button class="btn primary" data-action="apply">应用路由更改</button>` : '<span class="badge ok">路由已同步</span>'}</div></div></div>`;

  html += `<div class="card" id="github-fallback-card"><div class="between"><div><h2>GitHub 专用兜底（所有终端）</h2><p class="muted small">所有连接路由器的终端访问 <span class="mono">*.github.com</span> 及 GitHub 下载资源域名时，经 Github 代理组访问（可在 OpenBox 面板的 Github 组切换代理/直连），DNS 由 OpenBox dns-proxy 远程解析；下面的方案用于精确 S3/Fastly 域名列表与镜像参考。方案切换后需应用路由；自动模式在测速后选择延迟最低的方案。</p></div><div class="row"><span class="badge ${gh.enabled ? 'ok' : 'warn'}">${gh.enabled ? '已启用' : '已停用'}</span><button class="btn small ${gh.enabled ? 'danger' : 'primary'}" data-action="fallback-toggle-github">${gh.enabled ? '停用 GitHub 兜底' : '启用 GitHub 兜底'}</button></div></div>`;
  if (gh.lastError) html += `<div class="banner danger" style="margin-top:10px">测速错误：${esc(gh.lastError)}</div>`;
  html += `<div class="row" style="margin-top:12px">
    <button class="btn small ${gh.mode === 'auto' ? 'primary' : ''}" data-action="fallback-github-auto">自动（按延迟选择）</button>
    <span class="muted small">当前模式：${gh.mode === 'auto' ? '自动' : '手动'} · 当前方案：<strong>${esc(selectedName)}</strong></span>
    <button class="btn small" data-action="fallback-github-refresh" ${gh.refreshing ? 'disabled' : ''}>${gh.refreshing ? '测速中…' : '刷新全网源并测速'}</button>
    ${gh.last?.at ? `<span class="muted small">上次测速：${esc(fmtTime(gh.last.at))}</span>` : ''}
  </div>`;
  if (!results.length) {
    html += `<div class="empty" style="margin-top:12px">暂无测速结果。点击“刷新全网源并测速”获取 GitHub520、ittuann、adoyle-h、官方 DNS 和合并优选的前五方案。</div>`;
  } else {
    html += `<div class="table-wrap" style="margin-top:10px"><table><thead><tr>
      <th>选择</th><th>方案</th><th>类型</th><th>覆盖</th><th>延迟</th><th>域名</th><th>更新时间</th><th>状态</th>
    </tr></thead><tbody>`;
    for (const r of results.slice(0, 5)) {
      const active = gh.selected === r.id;
      const stateBadge = r.valid ? '<span class="badge ok">可用</span>' : (r.error ? '<span class="badge danger">失败</span>' : '<span class="badge warn">不可用</span>');
      html += `<tr>
        <td><button class="btn tiny ${active ? 'primary' : ''}" data-action="fallback-github-select" data-id="${esc(r.id)}">${active ? (gh.mode === 'auto' ? '自动选中' : '已固定') : '切换'}</button></td>
        <td><strong>${esc(r.name)}</strong>${active ? ' <span class="badge accent">当前</span>' : ''}<div class="small muted">${esc(r.note || '')}</div></td>
        <td class="small">${typeLabel(r)}</td>
        <td>${r.coverage}/${r.totalKeyDomains}</td>
        <td>${r.scoreMs != null ? esc(String(r.scoreMs)) + ' ms' : '—'}</td>
        <td>${r.domainCount}</td>
        <td class="mono">${esc(fmtTime(r.updatedAt || r.fetchedAt))}</td>
        <td>${stateBadge}${r.error ? `<div class="small muted">${esc(r.error)}</div>` : ''}</td>
      </tr>`;
    }
    html += `</tbody></table></div>`;
    html += `<p class="hint">五个方案：GitHub520、ittuann/GitHub-IP-hosts、adoyle-h/GitHub-IP-hosts、合并优选（每域名取最快 IP）、官方 DNS。延迟为关键 GitHub 域名/IP 的 TCP 443 测速平均值；覆盖为关键域名命中数。自动模式选择最快可用方案；手动点击“切换”固定该方案。${S.state?.pending ? '当前有路由改动待应用。' : ''}</p>`;
  }
  if (hosts) {
    html += `<p class="hint">当前生效映射：来源 <strong>${esc(hosts.name || hosts.source || '—')}</strong>，更新于 ${esc(fmtTime(hosts.at))}，共 ${hostDomains.length} 个域名；GitHub 路由经 Github 代理组（可在 OpenBox 面板的 Github 组切换代理/直连），DNS 由 OpenBox dns-proxy 远程解析；该映射用于精确 S3/Fastly 路由域名列表与镜像参考，不再把 GitHub 域名强制解析到 hosts IP。</p>`;
    html += `<details style="margin-top:10px"><summary>查看当前 GitHub IP 映射（精确 S3/Fastly 列表/镜像参考，${hostDomains.length} 个域名）</summary><div class="table-wrap" style="margin-top:10px;max-height:360px"><table><thead><tr><th>域名</th><th>IP</th></tr></thead><tbody>${hostDomains.map(([domain, ip]) => `<tr><td class="mono">${esc(domain)}</td><td class="mono">${esc(ip)}</td></tr>`).join('')}</tbody></table></div></details>`;
  }
  if (gh.sources?.length) {
    html += `<p class="hint">全网源：${gh.sources.map((s) => `${esc(s.name)}${s.fetch?.some((x) => x.proxy) ? '（经本机 OpenBox 代理获取）' : '（直连获取）'}`).join('；')}；每次刷新还会并行测速当前 ghproxy 下载镜像。透明 DNS/IP 加速无法改写 HTTPS 的 github.com 路径；下面 ghproxy 类镜像仅作为手动下载前缀参考。</p>`;
  }
  html += `</div>`;

  html += `<div class="card"><div class="between"><div><h2>GitHub 文件下载镜像（参考，当前可用前五）</h2><p class="muted small">这些是路径前缀型镜像，需要客户端把 <span class="mono">https://github.com/...</span> 改成 <span class="mono">https://镜像前缀/https://github.com/...</span>；不会透明改写所有终端的 github.com 访问。透明生效的是上面的 DNS/IP 直连方案。</p></div></div>`;
  if (!mirrors.length) {
    html += `<div class="empty" style="margin-top:10px">暂无镜像测速结果；请先刷新测速。</div>`;
  } else {
    html += `<div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>镜像</th><th>状态</th><th>延迟</th><th>使用前缀</th></tr></thead><tbody>`;
    for (const m of mirrors) {
      html += `<tr><td><strong>${esc(m.name)}</strong></td><td>${m.ok ? '<span class="badge ok">可用</span>' : `<span class="badge danger">失败</span>`}${m.error ? `<div class="small muted">${esc(m.error)}</div>` : ''}</td><td>${m.ms != null ? esc(String(m.ms)) + ' ms' : '—'}</td><td class="mono">https://${esc(m.name)}/</td></tr>`;
    }
    html += `</tbody></table></div>`;
    html += `<p class="hint">镜像只作为手动下载参考，不参与“所有终端 github.com 透明直连”的选择；透明方案始终是上面五个 GitHub DNS/IP 方案之一。</p>`;
  }
  html += `</div>`;
  return html;
}

function renderNodes() {
  if (S.loadingProxies && !S.proxies) return `<div class="card"><div class="row"><span class="spinner"></span> 正在读取节点与策略…</div></div>`;
  if (!S.proxies) return `<div class="card"><div class="between"><div><h2>节点 / 订阅</h2><p class="muted small">查看订阅、节点、当前策略选择和延迟。</p></div><button class="btn primary" data-action="load-nodes">加载节点</button></div></div>`;
  const p = S.proxies;
  const policies = p.policies || [];
  const groups = p.controllerGroups || p.groups || [];
  const nodes = p.nodes || [];
  const auto = S.catalog?.targets?.auto;
  let html = `<div class="card"><h2>使用方式</h2><p class="muted small">每个应用的分流目标在「应用库」里设置：可跟随 OpenBox 现有策略、节点组、具体节点、自动优选。具体节点和按订阅自动优选会按需加载；自动优选全部节点会加载全部节点。</p></div>`;
  html += `<div class="card"><h2>OpenBox 分流策略</h2><div class="table-wrap"><table><thead><tr><th>策略</th><th>当前选择</th><th>默认</th><th>规则集</th></tr></thead><tbody>`;
  for (const pol of policies) {
    html += `<tr><td><strong>${esc(pol.name)}</strong></td><td>${esc(pol.now || '—')}</td><td>${esc(pol.default || '—')}</td><td class="small">${esc((pol.rulesets || []).join('、') || '—')}</td></tr>`;
  }
  html += `</tbody></table></div></div>`;
  if (auto) {
    html += `<div class="card"><h2>自动优选</h2><p class="muted small">按 URLTest 延迟自动选择最快节点；在应用库里把目标设为自动优选后生效。</p><div class="list">`;
    html += `<div class="list-item"><div class="top"><strong>${esc(auto.all.tag)}</strong><span class="badge">全部节点 · ${auto.all.nodeCount} 个</span></div></div>`;
    for (const s of auto.subs || []) {
      html += `<div class="list-item"><div class="top"><strong>${esc(s.tag)}</strong><span class="badge">${esc(s.name)} · ${s.nodeCount} 个</span></div></div>`;
    }
    html += `</div></div>`;
  }
  html += `<div class="card"><h2>当前节点组 / 策略选择</h2><div class="table-wrap"><table><thead><tr><th>名称</th><th>类型</th><th>当前</th><th>延迟</th></tr></thead><tbody>`;
  for (const g of groups) {
    html += `<tr><td><strong>${esc(g.name)}</strong></td><td>${esc(g.type || '')}</td><td>${esc(g.now || '—')}</td><td>${g.delay != null ? esc(String(g.delay)) + ' ms' : '—'}</td></tr>`;
  }
  html += `</tbody></table></div></div>`;
  html += `<div class="card"><div class="between"><h2>订阅与节点</h2><span class="muted small">共 ${nodes.length} 个节点</span></div>
    <div class="toolbar"><input id="node-search" type="search" placeholder="搜索节点 / 地区 / 订阅"></div>
    <div class="table-wrap"><table><thead><tr><th>节点</th><th>地区</th><th>订阅</th><th>类型</th><th>评分</th><th>延迟</th></tr></thead><tbody>`;
  for (const n of nodes) {
    const search = `${n.name} ${n.region || ''} ${n.subscription || ''} ${n.type || ''}`.toLowerCase();
    html += `<tr data-node-search="${esc(search)}"><td><strong>${esc(n.name)}</strong></td><td>${esc(n.region || '—')}</td><td>${esc(n.subscription || '—')}</td><td>${esc(n.type || '—')}</td><td>${n.score != null ? esc(String(n.score)) : '—'}</td><td>${n.delay != null ? esc(String(n.delay)) + ' ms' : '—'}</td></tr>`;
  }
  html += `</tbody></table></div><p class="hint">节点列表来自已启用订阅；未被应用引用的节点不会加载进内核，避免内存占用升高。</p></div>`;
  return html;
}

function renderEngines() {
  const st = S.state;
  const engines = st.engines || {};
  const active = st.activeEngine || '';
  const order = ['openbox', 'openclash', 'passwall', 'shadowsocksr'];
  const audit = st.engineAudit || null;
  const imports = st.engineImports || {};
  const groupReport = st.openboxGroups || null;
  const otherEngineRunning = ['openclash', 'passwall', 'shadowsocksr'].some((id) => st.engines?.[id]?.running);
  const groupSyncDisabled = active === 'conflict' || (active && active !== 'openbox') || otherEngineRunning;
  let html = '';
  if (active === 'conflict') {
    html += `<div class="banner danger">检测到多个代理引擎同时运行。请只保留一个数据面（OpenBox / OpenClash / Passwall / ShadowSocksR Plus+），避免防火墙与 TUN 冲突。</div>`;
  } else if (active && active !== 'openbox') {
    html += `<div class="banner">当前数据面是 ${esc(engineLabel(active))}，OpenBox 未接管流量。OpenBox 规则应用和回滚已暂时禁用；多引擎切换适配器/编排尚未接入。</div>`;
  } else if (!active) {
    html += `<div class="banner">没有检测到运行中的代理数据面。</div>`;
  } else {
    html += `<div class="banner info">当前数据面：OpenBox。应用库与设备策略由 OpenBox 适配器管理。</div>`;
  }
  if (audit) {
    html += `<div class="card"><div class="between"><h2>引擎冲突审计</h2>${audit.ok ? '<span class="badge ok">通过</span>' : '<span class="badge danger">有冲突</span>'}</div>`;
    if (audit.conflicts?.length) {
      html += `<div class="banner danger" style="margin-top:8px">${audit.conflicts.map((x) => esc(x)).join('<br>')}</div>`;
    }
    if (audit.warnings?.length) {
      html += `<div class="banner" style="margin-top:8px">${audit.warnings.map((x) => esc(x)).join('<br>')}</div>`;
    }
    if (!audit.conflicts?.length && !audit.warnings?.length) {
      html += `<p class="muted small" style="margin-top:8px">${esc(audit.summary || '未发现代理引擎配置冲突')}：单一数据面、启动守卫、端口与自启项均正常。</p>`;
    }
    html += `<p class="hint">审计只读检查，不会启动、停止或切换代理引擎；发现冲突时先停止多余引擎再导入规则。</p></div>`;
  }
  html += `<div class="card"><div class="between"><h2>OpenBox 分组策略 / 节点选择</h2><button class="btn small" data-action="sync-openbox-groups" ${groupSyncDisabled ? 'disabled' : ''} title="${esc(groupSyncDisabled ? '当前有其它引擎在运行或状态冲突，暂不可写入' : '只写入配置，不启用、不启动其它引擎')}">同步到其他三引擎</button></div>`;
  html += `<p class="muted small">把当前 OpenBox 的 selector/urltest 分组、成员与每个分组的默认选点写入 OpenClash、PassWall、ShadowSocksR Plus+。只准备配置，不启用、不启动、不切换引擎，也不修改它们的全局主节点。</p>`;
  if (groupReport) {
    html += `<p class="muted small" style="margin-top:7px"><strong>上次同步</strong> ${esc(fmtTime(groupReport.at))} · ${esc(groupReport.summary || '')}</p>`;
    const rows = (groupReport.engines || []).map((x) => `${engineLabel(x.engine)}: ${x.ok ? '已写入' : (x.skipped ? '已跳过' : '失败')}${x.summary ? ' · ' + x.summary : ''}${x.error ? ' · ' + x.error : ''}`);
    if (rows.length) html += `<div class="muted small">${rows.map((x) => `· ${esc(x)}`).join('<br>')}</div>`;
    if (Array.isArray(groupReport.warnings) && groupReport.warnings.length) {
      html += `<div class="muted small">${groupReport.warnings.map((x) => `⚠ ${esc(x)}`).join('<br>')}</div>`;
    }
  }
  html += `<p class="hint">PassWall 没有 selector 分组类型，分组以 _shunt / _balancing 节点保存；SSR 经典规则列表不能保留多策略分组，因此额外生成一个 Clash 格式的 OpenBox 分组策略节点（内含分组、选点与当前分流规则）。OpenClash 使用原生 proxy-groups。</p></div>`;
  html += `<div class="card"><h2>代理引擎</h2><div class="grid cols-2">`;
  for (const id of order) {
    const e = engines[id] || { id, name: engineLabel(id), installed: false, enabled: false, running: false, usable: false, capabilities: {}, adapter: 'pending' };
    const caps = e.capabilities || {};
    const isActive = active === id;
    const badges = [];
    badges.push(e.installed ? '<span class="badge ok">已安装</span>' : '<span class="badge">未安装</span>');
    badges.push(e.enabled ? '<span class="badge ok">已启用</span>' : '<span class="badge">未启用</span>');
    badges.push(e.running ? '<span class="badge ok">运行中</span>' : '<span class="badge">未运行</span>');
    badges.push(e.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">不可用</span>');
    if (isActive) badges.push('<span class="badge accent">当前数据面</span>');
    const detail = id === 'openbox'
      ? `内核 ${esc(e.kernel || '—')} · 按需节点`
      : id === 'openclash'
        ? `配置数 ${e.configs ?? 0}`
        : `节点数 ${e.nodes ?? 0}`;
    const capText = `整机设备策略 ${caps.devicePolicy ? '✓' : '—'} · 应用+设备例外 ${caps.deviceItemPolicy ? '✓' : '—'} · 自动优选 ${caps.auto ? '✓' : '—'}`;
    const adapterText = e.adapter === 'ready'
      ? '数据面配置适配器已接入'
      : (e.importAdapter === 'ready' ? '规则导入适配器已接入；数据面切换待接入' : '配置适配器待接入');
    const action = isActive
      ? '<span class="badge accent">当前引擎</span>'
      : e.adapter !== 'ready'
        ? '<span class="badge warn">切换适配器待接入</span>'
        : e.usable
          ? '<span class="badge">可切换（编排待接入）</span>'
          : '<span class="badge">未配置/未启用</span>';
    const importDisabled = id === 'openbox'
      ? (!e.installed || active === 'conflict' || (active && active !== 'openbox'))
      : (!e.installed || e.running || active === 'conflict');
    const importLabel = id === 'openbox' ? '导入当前规则到 OpenBox' : `导入当前规则到 ${engineLabel(id)}`;
    const importHint = id === 'openbox'
      ? '应用当前应用库 / 设备策略到 OpenBox（有变更时会重启内核）'
      : (e.running ? '该引擎正在运行，暂不可导入；请先停止' : '只写入规则，不启用、不启动该引擎');
    const imp = imports[id] || null;
    html += `<div class="card" style="margin-top:0"><div class="between"><h2>${engineLabel(id)}</h2><div class="row">${badges.join('')}</div></div>
      <p class="muted small">${detail} · ${capText}</p>
      <p class="muted small">${adapterText}</p>
      <div class="row" style="margin-top:8px">${action}<button class="btn small" data-action="import-engine" data-engine="${id}" ${importDisabled ? 'disabled' : ''} title="${esc(importHint)}">${esc(importLabel)}</button></div>`;
    if (imp) {
      html += `<p class="muted small" style="margin-top:7px"><strong>上次导入</strong> ${esc(fmtTime(imp.at))} · ${esc(imp.summary || '')}</p>`;
      if (Array.isArray(imp.warnings) && imp.warnings.length) {
        html += `<div class="muted small">${imp.warnings.map((x) => `⚠ ${esc(x)}`).join('<br>')}</div>`;
      }
      if (Array.isArray(imp.notes) && imp.notes.length) {
        html += `<div class="muted small">${imp.notes.map((x) => `· ${esc(x)}`).join('<br>')}</div>`;
      }
    }
    html += `</div>`;
  }
  html += `</div></div>`;
  html += `<div class="card"><h2>引擎切换与守卫</h2>
    <p class="muted small">当前只有 OpenBox 数据面配置适配器已接入。OpenClash / Passwall / ShadowSocksR Plus+ 已接入“规则导入”适配器：只把当前应用库规则写入各自原生规则格式，不启用、不启动、不切换数据面；数据面切换与编排仍待接入。</p>
    <p class="muted small">导入按钮支持四个引擎：OpenBox 走安全 apply（会重启内核）；OpenClash 写入托管规则文件和自定义覆写钩子；Passwall 创建/更新 splm 分流节点；ShadowSocksR Plus+ 写入 black/white/deny 列表（仅代理/直连/拒绝三类）。OpenBox 的分组策略和默认选点由上方“同步到其他三引擎”单独写入：OpenClash 用原生 proxy-groups，PassWall 用 _shunt/_balancing 分组节点，SSR 额外生成一个 Clash 格式的分组策略节点。</p>
    <p class="muted small">切换到其他引擎前必须协调 OpenBox 守卫（ob-config-guard / ob-health）和隐私拦截面板，避免两个数据面同时接管路由。当前引擎不是 OpenBox 时，OpenBox 的 apply/rollback 已在服务端禁用。</p>
    <p class="muted small">OpenBox 适配器支持整机设备策略和应用+设备例外；OpenClash（mihomo）规则原生支持按源 IP 和设备+应用；Passwall / ShadowSocksR Plus+ 当前评估为可做整机设备策略，设备+应用例外可能受其原生规则能力限制。</p>
  </div>`;
  return html;
}

function renderDiagnostics() {
  const st = S.state;
  const ob = st.openbox || {};
  const eng = st.engines || {};
  const snaps = S.snapshots || [];
  const aud = S.audit || [];
  let html = '';
  html += `<div class="card"><h2>引擎状态与切换</h2>
    <table><thead><tr><th>引擎</th><th>状态</th><th>说明</th></tr></thead><tbody>
      <tr><td><strong>Open-Box / sing-box</strong></td><td>${ob.running ? '<span class="badge ok">运行中</span>' : '<span class="badge danger">未运行</span>'}</td><td>${esc(ob.kernel?.singbox || '')}</td></tr>
      <tr><td><strong>OpenClash</strong></td><td>${eng.openclash?.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">未启用/未配置</span>'}</td><td>已安装：${eng.openclash?.installed ? '是' : '否'} · 启用：${eng.openclash?.enabled ? '是' : '否'} · 配置数：${eng.openclash?.configs ?? 0}</td></tr>
      <tr><td><strong>Passwall</strong></td><td>${eng.passwall?.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">未启用</span>'}</td><td>已安装：${eng.passwall?.installed ? '是' : '否'} · 启用：${eng.passwall?.enabled ? '是' : '否'}</td></tr>
      <tr><td><strong>ShadowSocksR Plus+</strong></td><td>${eng.shadowsocksr?.usable ? '<span class="badge ok">可用</span>' : '<span class="badge">未启用</span>'}</td><td>已安装：${eng.shadowsocksr?.installed ? '是' : '否'} · 启用：${eng.shadowsocksr?.enabled ? '是' : '否'} · 节点数：${eng.shadowsocksr?.nodes ?? 0}</td></tr>
    </tbody></table>
    <p class="hint">当前数据面：${esc(engineLabel(st.activeEngine || '') || '无')}。OpenBox 数据面适配器已接入；OpenClash / Passwall / ShadowSocksR Plus+ 已接入规则导入（在“引擎”页），数据面切换与 OpenBox 守卫/隐私面板协调待接入。OpenBox 面板可正常应用/重启/升级；redirect/TUN 模式下防火墙均由独立守护同步。</p>
    <div class="row" style="margin-top:10px"><button class="btn" data-action="refresh">刷新状态</button><button class="btn" data-action="force-apply" ${st.activeEngine && st.activeEngine !== 'openbox' ? 'disabled' : ''}>强制重新应用</button></div>
  </div>`;
  html += `<div class="card"><h2>应用状态</h2><div class="grid cols-2">
    <div><div class="muted small">上次应用</div><div>${esc(fmtTime(st.lastApplyAt))}</div></div>
    <div><div class="muted small">待应用 / 漂移</div><div>${st.pending ? '<span class="badge warn">有未应用</span>' : '<span class="badge ok">已同步</span>'} ${st.drift ? '<span class="badge danger">配置漂移</span>' : ''}</div></div>
    <div><div class="muted small">基础配置来源</div><div>${esc(st.baseSource || '—')}</div></div>
    <div><div class="muted small">节点</div><div>内核中 ${st.summary?.nodesTotal ?? 0} 个 · 可用 ${st.summary?.nodesAvailable ?? 0} 个</div></div>
  </div>${st.errors?.length ? `<div class="banner danger" style="margin-top:12px">${st.errors.map((e) => esc(e.message || e)).join('<br>')}</div>` : ''}</div>`;
  html += `<div class="card"><div class="between"><h2>可回滚配置快照</h2><span class="muted small">仅显示带配置快照</span></div>`;
  const withConfig = snaps.filter((s) => s.has_config || s.has_config === 1);
  if (!withConfig.length) html += `<div class="empty">还没有配置快照</div>`;
  else {
    html += `<div class="table-wrap"><table><thead><tr><th>#</th><th>时间</th><th>原因</th><th>操作</th></tr></thead><tbody>`;
    for (const s of withConfig) {
      html += `<tr><td>${s.id}</td><td>${esc(fmtTime(s.at))}</td><td>${esc(s.reason || '')}</td><td><button class="btn small" data-action="rollback" data-id="${s.id}">回滚</button></td></tr>`;
    }
    html += `</tbody></table></div>`;
  }
  html += `<p class="hint">回滚会恢复快照里的 config.json / GOOD 并重启 OpenBox 内核。当前状态会先保存为一个 undo 快照。</p></div>`;
  html += `<div class="card"><h2>最近操作</h2>`;
  if (!aud.length) html += `<div class="empty">暂无操作记录</div>`;
  else {
    html += `<div class="table-wrap"><table><thead><tr><th>时间</th><th>操作</th><th>详情</th></tr></thead><tbody>`;
    for (const a of aud.slice(0, 60)) {
      html += `<tr><td class="small">${esc(fmtTime(a.at))}</td><td><span class="badge">${esc(a.action)}</span></td><td class="mono">${esc(a.detail || '')}</td></tr>`;
    }
    html += `</tbody></table></div>`;
  }
  html += `</div>`;
  return html;
}

function bindAfterRender() {
  const itemSearch = document.getElementById('item-search');
  if (itemSearch) {
    itemSearch.addEventListener('input', () => {
      S.search = itemSearch.value;
      applyItemFilters();
    });
    applyItemFilters();
  }
  const nodeSearch = document.getElementById('node-search');
  if (nodeSearch) {
    nodeSearch.addEventListener('input', () => {
      const q = nodeSearch.value.trim().toLowerCase();
      $$('#view tr[data-node-search]').forEach((tr) => {
        tr.style.display = !q || (tr.dataset.nodeSearch || '').includes(q) ? '' : 'none';
      });
    });
  }
  $$('#view [data-discovery-filter]').forEach((input) => {
    input.addEventListener('input', () => {
      const scope = input.dataset.discoveryFilter;
      if (!scope) return;
      S.discoveryFilters[scope] = input.value;
      applyDiscoveryFilterScope(scope);
    });
    const scope = input.dataset.discoveryFilter;
    if (scope) applyDiscoveryFilterScope(scope);
  });
  $$('#view [data-conn-limit]').forEach((select) => {
    select.addEventListener('change', () => {
      const scope = select.dataset.connLimit;
      if (!scope) return;
      S.connLimits[scope] = Number(select.value) || 0;
      render();
    });
  });
}
function applyDiscoveryFilterScope(scope) {
  const q = String(S.discoveryFilters?.[scope] || '').trim().toLowerCase();
  $$(`#view [data-s-filter-scope="${scope}"]`).forEach((el) => {
    el.style.display = !q || (el.dataset.sFilter || '').toLowerCase().includes(q) ? '' : 'none';
  });
}
function discoveryFilterBar(scope, placeholder) {
  const value = S.discoveryFilters?.[scope] || '';
  return `<div class="toolbar" style="margin-top:8px">
    <input type="search" data-discovery-filter="${esc(scope)}" placeholder="${esc(placeholder)}" value="${esc(value)}">
    <button class="btn small" data-action="clear-discovery-filter" data-scope="${esc(scope)}">清除筛选</button>
  </div>`;
}
function connectionFilterBar(scope, placeholder, total, shown) {
  const value = S.discoveryFilters?.[scope] || '';
  const limit = Number(S.connLimits?.[scope] ?? 0);
  const options = [50, 100, 200, 500, 0].map((n) =>
    `<option value="${n}"${limit === n ? ' selected' : ''}>${n || '全部'}</option>`
  ).join('');
  const count = limit > 0 && total > shown ? `显示前 ${shown} / 共 ${total} 条` : `共 ${total} 条`;
  return `<div class="toolbar conn-toolbar" style="margin-top:8px">
    <input type="search" data-discovery-filter="${esc(scope)}" placeholder="${esc(placeholder)}" value="${esc(value)}">
    <label class="conn-limit"><span class="muted small">显示</span><select data-conn-limit="${esc(scope)}">${options}</select><span class="muted small">条</span></label>
    <span class="conn-count">${esc(count)}</span>
    <button class="btn small" data-action="clear-discovery-filter" data-scope="${esc(scope)}">清除筛选</button>
  </div>`;
}
function applyItemFilters() {
  const q = (S.search || '').trim().toLowerCase();
  const cats = S.catalog?.categories || [];
  const selected = cats.find((c) => c.id === S.categoryFilter) || null;
  const treeIds = new Set([S.categoryFilter, ...cats.filter((c) => c.parent_id === S.categoryFilter).map((c) => c.id)]);
  const sub = S.subcategoryFilter && S.subcategoryFilter !== 'all' ? S.subcategoryFilter : '';
  const subCat = sub ? (cats.find((c) => c.id === sub) || null) : null;
  let visible = 0;
  $$('.item-card').forEach((card) => {
    let okCat = true;
    if (S.categoryFilter !== 'all') {
      if (sub) {
        if (subCat?.virtual_kind === 'favorite') {
          okCat = card.dataset.favorite === '1' && treeIds.has(card.dataset.category);
        } else {
          okCat = card.dataset.category === sub;
        }
      }
      else if (selected && !selected.parent_id) {
        okCat = treeIds.has(card.dataset.category);
      } else {
        okCat = card.dataset.category === S.categoryFilter;
      }
    }
    const okQ = !q || (card.dataset.search || '').includes(q);
    card.style.display = okCat && okQ ? '' : 'none';
    if (okCat && okQ) visible++;
  });
  const count = document.getElementById('item-count');
  if (count) count.textContent = `显示 ${visible} / ${(S.catalog?.items || []).length} 个应用`;
}

/* ----------------------------- item modal ----------------------------- */

function option(value, label, selected) {
  return `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(label)}</option>`;
}
const TARGET_TYPE_DEFS = {
  inherit: {
    label: '沿用原策略',
    note: '应用按应用库条目当前目标；应用库组按组内各应用当前目标。',
  },
  category: {
    label: '跟随组默认目标',
    note: '使用该应用所在分组（或父分组）的组默认目标。',
  },
  none: {
    label: '不设置（继承父级）',
    note: '本分组不单独设置默认目标，跟随父分组。',
  },
  policy: {
    label: 'OpenBox 策略',
    note: '使用 OpenBox 现有策略（如国内、国外、AI 等）。',
  },
  auto: {
    label: '自动优选',
    note: '在可用节点中按延迟自动选择。',
  },
  group: {
    label: '节点组',
    note: '使用手动节点组作为出站。',
  },
  node: {
    label: '具体节点',
    note: '只加载并使用指定节点。',
  },
  direct: {
    label: '固定直连（旧配置）',
    note: '旧配置兼容；已统一为 OpenBox 策略组“国内”（该组当前默认直连）。',
  },
  reject: {
    label: '拒绝（旧配置）',
    note: '旧配置兼容；新目标不再提供引擎拒绝选项。',
  },
};
const TARGET_CONTEXTS = {
  device: ['policy', 'auto', 'group', 'node'],
  exception: ['inherit', 'policy', 'auto', 'group', 'node'],
  item: ['category', 'policy', 'auto', 'group', 'node'],
  category: ['none', 'policy', 'auto', 'group', 'node'],
  ai: ['policy', 'auto', 'group', 'node'],
};
function targetTypeFromValue(value) {
  const v = String(value || '');
  if (!v) return 'none';
  if (v === 'direct' || v === 'reject' || v === 'inherit' || v === 'category' || v === 'none') return v;
  if (v.startsWith('policy:')) return 'policy';
  if (v === 'auto_all' || v.startsWith('auto_sub:')) return 'auto';
  if (v.startsWith('group:')) return 'group';
  if (v.startsWith('node:')) return 'node';
  return 'policy';
}
function targetTypeHasDetail(type) {
  return type === 'policy' || type === 'auto' || type === 'group' || type === 'node';
}
function buildTargetTypeOptionsHtml(context, value) {
  const allowed = TARGET_CONTEXTS[context] || TARGET_CONTEXTS.device;
  const type = targetTypeFromValue(value);
  const types = allowed.includes(type) ? allowed : [type, ...allowed];
  return types.map((t) => option(t, TARGET_TYPE_DEFS[t]?.label || t, type)).join('');
}
function targetTypeNote(type) {
  return TARGET_TYPE_DEFS[type]?.note || '';
}
function buildTargetDetailOptionsHtml(type, value) {
  const selected = String(value || '');
  const t = S.catalog?.targets || {};
  let html = '';
  let found = false;
  if (type === 'policy') {
    for (const p of t.policies || []) {
      const v = 'policy:' + p.name;
      if (v === selected) found = true;
      html += option(v, p.name === '国内' ? '国内（OpenBox 策略）' : p.name, selected);
    }
  } else if (type === 'auto') {
    const auto = t.auto || { all: null, subs: [] };
    if (auto.all) {
      if (selected === 'auto_all') found = true;
      html += option('auto_all', `全部节点（${auto.all.nodeCount} 个，较重；建议按订阅自动）`, selected);
    }
    for (const s of auto.subs || []) {
      const v = 'auto_sub:' + s.id;
      if (v === selected) found = true;
      html += option(v, `${s.name}（${s.nodeCount} 个，按需加载）`, selected);
    }
  } else if (type === 'group') {
    for (const g of t.groups || []) {
      const v = 'group:' + g.name;
      if (v === selected) found = true;
      html += option(v, g.name, selected);
    }
  } else if (type === 'node') {
    for (const sub of t.nodesBySub || []) {
      html += `<optgroup label="${esc(sub.name || '订阅')}">`;
      for (const n of sub.nodes || []) {
        const v = 'node:' + n.tag;
        if (v === selected) found = true;
        html += option(v, `${n.region ? n.region + ' · ' : ''}${n.tag}`, selected);
      }
      html += `</optgroup>`;
    }
  }
  if (selected && targetTypeFromValue(selected) === type && !found) {
    const fallbackLabel = `当前目标：${targetLabel(parseTarget(selected))}`;
    html = option(selected, fallbackLabel, selected) + html;
  }
  return html;
}
function targetPickerHtml(opts = {}) {
  const value = String(opts.value || '');
  const context = opts.context || 'device';
  const id = opts.id || '';
  const inputClass = opts.inputClass || '';
  const showNote = opts.note !== false;
  const type = targetTypeFromValue(value);
  const hasDetail = targetTypeHasDetail(type);
  const dataAttrs = Object.entries(opts.data || {})
    .map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`).join('');
  const note = showNote
    ? `<span class="target-picker-note muted small">${esc(targetTypeNote(type))}</span>`
    : '';
  return `<span class="target-picker" data-target-context="${esc(context)}">
    <input type="hidden"${id ? ` id="${esc(id)}"` : ''} class="target-picker-value${inputClass ? ' ' + esc(inputClass) : ''}" value="${esc(value)}"${dataAttrs}>
    <select class="target-picker-type" aria-label="目标类型">${buildTargetTypeOptionsHtml(context, value)}</select>
    <select class="target-picker-detail" aria-label="具体目标"${hasDetail ? '' : ' style="display:none"'}>${hasDetail ? buildTargetDetailOptionsHtml(type, value) : ''}</select>
    ${note}
  </span>`;
}
function initTargetPickerHost(hostId, id, value, context, opts = {}) {
  const host = document.getElementById(hostId);
  if (!host) return;
  host.innerHTML = targetPickerHtml({ id, value, context, ...opts });
}
function setTargetPickerValueById(id, value) {
  const hidden = document.getElementById(id);
  if (!hidden) return;
  const picker = hidden.closest('.target-picker');
  if (!picker) {
    hidden.value = value;
    return;
  }
  const typeSelect = picker.querySelector('.target-picker-type');
  const detailSelect = picker.querySelector('.target-picker-detail');
  const note = picker.querySelector('.target-picker-note');
  const type = targetTypeFromValue(value);
  hidden.value = value;
  if (typeSelect) typeSelect.value = type;
  if (detailSelect) {
    if (targetTypeHasDetail(type)) {
      detailSelect.innerHTML = buildTargetDetailOptionsHtml(type, value);
      detailSelect.style.display = '';
      detailSelect.value = value;
    } else {
      detailSelect.innerHTML = '';
      detailSelect.style.display = 'none';
    }
  }
  if (note) note.textContent = targetTypeNote(type);
}
function buildCategorySelect(selected, opts = {}) {
  const excluded = new Set(opts.excludeIds || []);
  let html = option('', '未分类', selected);
  const cats = S.catalog?.categories || [];
  const topCats = cats.filter((c) => !c.parent_id && !c.virtual_kind);
  for (const c of topCats) {
    const hasOwn = !excluded.has(c.id);
    const children = cats.filter((x) => x.parent_id === c.id && !x.virtual_kind && !excluded.has(x.id));
    if (!children.length) {
      if (hasOwn) html += option(c.id, `${c.icon || ''} ${c.name}`.trim(), selected);
      continue;
    }
    html += `<optgroup label="${esc(`${c.icon || ''} ${c.name}`.trim())}">`;
    if (hasOwn) html += option(c.id, `${c.icon || ''} ${c.name}（未细分）`.trim(), selected);
    for (const ch of children) html += option(ch.id, `${ch.icon || ''} ${ch.name}`.trim(), selected);
    html += `</optgroup>`;
  }
  return html;
}
function fillRuleSuggest() {
  const dl = document.getElementById('rule-suggest');
  if (!dl) return;
  const rs = S.catalog?.targets?.ruleSets || { geosite: [], geoip: [] };
  const vals = [...new Set([...(rs.geosite || []), ...(rs.geoip || [])])];
  dl.innerHTML = vals.map((v) => `<option value="${esc(v)}"></option>`).join('');
}
function addRuleRow(rule = { type: 'domainSuffix', value: '' }) {
  const rows = document.getElementById('rule-rows');
  if (!rows) return;
  const row = document.createElement('div');
  row.className = 'rule-row';
  const select = document.createElement('select');
  select.dataset.ruleType = '1';
  for (const [v, label] of RULE_TYPES) {
    const o = document.createElement('option');
    o.value = v; o.textContent = label;
    if (v === rule.type) o.selected = true;
    select.appendChild(o);
  }
  const input = document.createElement('input');
  input.dataset.ruleValue = '1';
  input.value = rule.value || '';
  input.placeholder = RULE_PLACEHOLDER[rule.type] || '';
  input.setAttribute('list', 'rule-suggest');
  input.autocomplete = 'off';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small danger';
  btn.dataset.action = 'remove-rule';
  btn.textContent = '移除';
  row.append(select, input, btn);
  rows.appendChild(row);
}
function openItemModal(item = null, prefill = null) {
  S.editing = { id: item?.id || null };
  const isEdit = Boolean(item);
  $('#modal-title').textContent = isEdit ? '编辑应用' : '添加应用';
  $('#f-name').value = item?.name || prefill?.name || '';
  $('#f-icon').value = item?.icon || prefill?.icon || '🧩';
  $('#f-priority').value = item?.priority ?? 100;
  const kind = item?.kind || prefill?.kind || 'app';
  $('#f-kind').value = ['app', 'ranking', 'auto-collect'].includes(kind) ? kind : 'app';
  $('#f-desc').value = item?.description || prefill?.description || '';
  $('#f-enabled').checked = item ? item.enabled !== 0 && item.enabled !== false : true;
  const subCat = (S.catalog?.categories || []).find((c) => c.id === S.subcategoryFilter) || null;
  const currentFilter = (S.subcategoryFilter && S.subcategoryFilter !== 'all' && !subCat?.virtual_kind)
    ? S.subcategoryFilter
    : (S.categoryFilter !== 'all' ? S.categoryFilter : '');
  const cat = item?.category_id ?? prefill?.category_id ?? currentFilter;
  $('#f-favorite').checked = Boolean(item?.favorite || prefill?.favorite);
  $('#f-force-global').checked = Boolean(item?.force_global || prefill?.force_global);
  $('#f-category').innerHTML = buildCategorySelect(cat || '');
  updateFavoriteVisibility();
  const target = item
    ? targetValueOf(item)
    : (prefill?.target || ((cat && effectiveCategoryTargetForClient(cat)) ? 'category' : 'policy:国外'));
  initTargetPickerHost('f-target-picker', 'f-target', target, 'item');
  fillRuleSuggest();
  const rows = document.getElementById('rule-rows');
  rows.innerHTML = '';
  const rules = item?.rules || prefill?.rules || [{ type: 'domainSuffix', value: '' }];
  for (const r of rules) addRuleRow(r);
  if (!rules.length) addRuleRow();
  $('#modal').style.display = 'flex';
  setTimeout(() => $('#f-name')?.focus(), 30);
}
function updateFavoriteVisibility() {
  const wrap = document.getElementById('f-favorite-wrap');
  if (!wrap) return;
  const category = document.getElementById('f-category')?.value || '';
  wrap.style.display = isDomesticCategoryId(category) ? '' : 'none';
}
function closeModal() {
  S.editing = null;
  $('#modal').style.display = 'none';
}
async function saveItemFromModal() {
  const name = $('#f-name').value.trim();
  if (!name) return toast('请填写应用名称', 'error');
  const target = parseTarget($('#f-target').value);
  const targetCategory = $('#f-category').value;
  if (target.target_mode === 'category' && (!targetCategory || !effectiveCategoryTargetForClient(targetCategory))) {
    return toast('当前分组及其父分组还没有设置组默认目标，请先设置组默认目标或选择具体目标', 'error');
  }
  const rules = $$('#rule-rows .rule-row').map((row) => ({
    type: row.querySelector('[data-rule-type]').value,
    value: row.querySelector('[data-rule-value]').value.trim(),
  })).filter((r) => r.value);
  if (!rules.length) return toast('至少添加一条匹配规则', 'error');
  const body = {
    name,
    category_id: $('#f-category').value,
    icon: $('#f-icon').value.trim(),
    kind: $('#f-kind').value,
    priority: (function (v) {
      if (v === '') return 100;
      var n = Number(v);
      return Number.isFinite(n) ? n : 100;
    }($('#f-priority').value)),
    description: $('#f-desc').value.trim(),
    enabled: $('#f-enabled').checked,
    favorite: $('#f-favorite').checked,
    force_global: $('#f-force-global').checked,
    rules,
    ...target,
  };
  try {
    if (S.editing?.id) await api('/api/items/' + encodeURIComponent(S.editing.id), 'PUT', body);
    else await api('/api/items', 'POST', body);
    closeModal();
    toast('已保存，记得点击“应用更改”使其生效');
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('保存失败：' + e.message, 'error');
  }
}

function categoryChildrenMap() {
  const cats = (S.catalog?.categories || []).filter((c) => !c.virtual_kind);
  const byParent = new Map();
  for (const c of cats) {
    if (!c.parent_id) continue;
    if (!byParent.has(c.parent_id)) byParent.set(c.parent_id, []);
    byParent.get(c.parent_id).push(c);
  }
  return { cats, byParent };
}
function categoryDescendantIds(rootId) {
  const { cats, byParent } = categoryChildrenMap();
  const byId = new Map(cats.map((c) => [c.id, c]));
  const out = new Set();
  const walk = (id) => {
    if (out.has(id) || !byId.has(id)) return;
    out.add(id);
    for (const child of byParent.get(id) || []) walk(child.id);
  };
  walk(rootId);
  return out;
}
function categoryTargetSummary(categoryId) {
  const ids = categoryDescendantIds(categoryId);
  const counts = new Map();
  for (const it of S.catalog?.items || []) {
    if ((it.enabled === 0 || it.enabled === false) || !ids.has(it.category_id)) continue;
    const label = targetLabel(it);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!entries.length) return '组内没有启用应用';
  if (entries.length === 1) return `原策略：${entries[0][0]}`;
  return `原策略：${entries.slice(0, 2).map(([label, n]) => `${label}×${n}`).join('、')}${entries.length > 2 ? ' 等' : ''}`;
}
function currentUnifiedDeviceTarget(kind) {
  const sel = $(kind === 'group' ? '#dp-group-target' : '#dp-item-target');
  if (sel?.value) return sel.value;
  return S.editingDevice ? defaultDeviceExceptionTarget(S.editingDevice) : 'inherit';
}
function ensureDevicePickTarget(kind, id) {
  const mapKey = kind === 'group' ? 'deviceGroupTargets' : 'deviceItemTargets';
  if (!S[mapKey] || typeof S[mapKey] !== 'object') S[mapKey] = {};
  if (!S[mapKey][id]) S[mapKey][id] = currentUnifiedDeviceTarget(kind);
  return S[mapKey][id];
}
function renderDeviceTargetRows(kind) {
  const perItem = kind === 'group' ? S.deviceGroupPerItem : S.deviceItemPerItem;
  const ids = kind === 'group' ? (S.deviceGroupPick || []) : (S.deviceItemPick || []);
  const hasPicks = ids.length > 0;
  const toggle = $(kind === 'group' ? '#dp-group-per-item' : '#dp-item-per-item');
  if (toggle) toggle.checked = Boolean(perItem);
  const toggleWrap = $(kind === 'group' ? '#dp-group-per-item-wrap' : '#dp-item-per-item-wrap');
  if (toggleWrap) toggleWrap.style.display = hasPicks ? '' : 'none';
  const targetForm = $(kind === 'group' ? '#dp-group-target-form' : '#dp-item-target-form');
  if (targetForm) targetForm.style.display = (hasPicks && !perItem) ? '' : 'none';
  const saveWrap = $(kind === 'group' ? '#dp-group-save-wrap' : '#dp-item-save-wrap');
  if (saveWrap) saveWrap.style.display = hasPicks ? '' : 'none';
  const wrap = $(kind === 'group' ? '#dp-group-target-wrap' : '#dp-item-target-wrap');
  if (wrap) wrap.style.display = '';
  const container = $(kind === 'group' ? '#dp-group-selected-targets' : '#dp-item-selected-targets');
  if (!container) return;
  if (!hasPicks || !perItem) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = ids.map((id) => {
    let name = id;
    let detail = '';
    if (kind === 'group') {
      const cat = categoryById(id);
      name = cat?.name || id;
      detail = categoryTargetSummary(id);
    } else {
      const it = (S.catalog?.items || []).find((x) => x.id === id);
      name = it?.name || id;
      detail = it ? `应用库规则：${targetLabel(it)}` : '应用库条目不存在';
    }
    const value = ensureDevicePickTarget(kind, id);
    return `<div class="list-item"><div class="top"><strong>${esc(name)}</strong>
      ${targetPickerHtml({ value, context: 'exception', inputClass: 'dp-pick-target', data: { kind, id }, note: false })}
      <button type="button" class="btn tiny" data-action="device-pick-remove" data-kind="${kind}" data-id="${esc(id)}">取消选择</button></div>
      <div class="body">${esc(detail)}</div></div>`;
  }).join('');
}
function renderDeviceGroupSection(device) {
  if (!device) return;
  const policies = device.groupPolicies || [];
  const list = $('#dp-groups');
  if (list) {
    if (!policies.length) list.innerHTML = '<div class="empty" style="padding:12px">还没有应用库组例外</div>';
    else list.innerHTML = policies.map((p) => {
      const warn = deviceExceptionSameAsBase(device, p) ? ' <span class="badge warn">与基础策略相同</span>' : '';
      return `<div class="list-item"><div class="top"><strong>${esc(categoryName(p.category_id))}</strong>
        ${targetPickerHtml({ value: targetValueOf(p), context: 'exception', inputClass: 'dp-ex-target', data: { kind: 'group', id: p.category_id }, note: false })}${warn}
        <button class="btn small" data-action="device-group-update" data-category-id="${esc(p.category_id)}" data-device-key="${esc(p.device_key || '')}">更新</button>
        <button class="btn small danger" data-action="device-group-delete" data-category-id="${esc(p.category_id)}" data-device-key="${esc(p.device_key || '')}">删除</button></div>
        <div class="body">应用库组例外：组内满足规则的流量走此目标，优先于基础策略${p.enabled === 0 ? '（已停用）' : ''}</div></div>`;
    }).join('');
  }
  const picks = $('#dp-group-picks');
  if (picks) {
    const { cats, byParent } = categoryChildrenMap();
    const existing = new Set(policies.map((p) => p.category_id));
    const roots = cats.filter((c) => !c.parent_id || !cats.some((x) => x.id === c.parent_id))
      .sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0) || String(a.name).localeCompare(String(b.name)));
    const rows = [];
    const walk = (cat, depth) => {
      if (!existing.has(cat.id)) {
        const childCount = (byParent.get(cat.id) || []).length;
        const appCount = (S.catalog?.items || []).filter((it) => (it.enabled !== 0 && it.enabled !== false)
          && categoryDescendantIds(cat.id).has(it.category_id)).length;
        rows.push({ cat, depth, childCount, appCount });
      }
      for (const child of (byParent.get(cat.id) || []).sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
        walk(child, depth + 1);
      }
    };
    for (const root of roots) walk(root, 0);
    picks.innerHTML = rows.length
      ? rows.map(({ cat, depth, childCount, appCount }) => `<label class="bulk-row">
          <input type="checkbox" class="dp-group-check" data-id="${esc(cat.id)}" ${S.deviceGroupPick.includes(cat.id) ? 'checked' : ''}>
          <span style="padding-left:${depth * 14}px"><strong>${esc(cat.name)}</strong>
            <span class="badge">${appCount} 个应用${childCount ? ' · 含子组' : ''}</span>
            <div class="muted small">${esc(categoryTargetSummary(cat.id))}</div></span></label>`).join('')
      : '<div class="empty">没有可添加的应用库组</div>';
  }
  renderDeviceTargetRows('group');
}

function renderDeviceItemSection(device) {
  if (!device) return;
  const policies = device.itemPolicies || [];
  const q = (S.deviceItemSearch || '').trim().toLowerCase();
  const list = $('#dp-items');
  if (list) {
    if (!policies.length) list.innerHTML = '<div class="empty" style="padding:12px">还没有应用库例外</div>';
    else list.innerHTML = policies.map((p) => {
      const item = (S.catalog?.items || []).find((it) => it.id === p.item_id);
      const warn = deviceExceptionSameAsBase(device, p) ? ' <span class="badge warn">与基础策略相同</span>' : '';
      return `<div class="list-item"><div class="top"><strong>${esc(item?.name || p.item_id)}</strong>
        ${targetPickerHtml({ value: targetValueOf(p), context: 'exception', inputClass: 'dp-ex-target', data: { kind: 'item', id: p.item_id }, note: false })}${warn}
        <button class="btn small" data-action="device-item-update" data-item-id="${esc(p.item_id)}" data-device-key="${esc(p.device_key || '')}">更新</button>
        <button class="btn small danger" data-action="device-item-delete" data-item-id="${esc(p.item_id)}" data-device-key="${esc(p.device_key || '')}">删除</button></div>
        ${item ? `<div class="body">${esc(categoryName(item.category_id))}</div>` : ''}</div>`;
    }).join('');
  }
  const picks = $('#dp-item-picks');
  if (picks) {
    const existing = new Set(policies.map((p) => p.item_id));
    const items = (S.catalog?.items || [])
      .filter((it) => it.enabled !== 0 && it.enabled !== false)
      .filter((it) => !existing.has(it.id))
      .filter((it) => !q || `${it.name} ${categoryName(it.category_id)}`.toLowerCase().includes(q))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    picks.innerHTML = items.length
      ? items.map((it) => `<label class="bulk-row">
          <input type="checkbox" class="dp-item-check" data-id="${esc(it.id)}" ${S.deviceItemPick.includes(it.id) ? 'checked' : ''}>
          <span><strong>${esc(it.name)}</strong> <span class="badge">${esc(categoryName(it.category_id))}</span>
          <div class="muted small">应用库规则：${esc(targetLabel(it))}</div></span></label>`).join('')
      : '<div class="empty">没有匹配的可添加应用库</div>';
  }
  renderDeviceTargetRows('item');
}

function updateDevicePickCounts(device) {
  if (!device) return;
  const c = deviceExceptionCounts(device);
  const groupPicked = (S.deviceGroupPick || []).length;
  const itemPicked = (S.deviceItemPick || []).length;
  const groupEl = $('#dp-group-count');
  if (groupEl) groupEl.textContent = `已有 ${c.groups} 个 · 已勾选 ${groupPicked} 个`;
  const itemEl = $('#dp-item-count');
  if (itemEl) itemEl.textContent = `已有 ${c.items} 个 · 已勾选 ${itemPicked} 个`;
}

function handleDevicePickChange(kind, id, checked) {
  const device = S.editingDevice;
  if (!device || !id) return;
  const key = kind === 'group' ? 'deviceGroupPick' : 'deviceItemPick';
  const list = kind === 'group' ? (S.deviceGroupPick || []) : (S.deviceItemPick || []);
  const set = new Set(list);
  if (checked) {
    const existing = deviceExceptionCounts(device).total;
    const picks = (S.deviceGroupPick || []).length + (S.deviceItemPick || []).length;
    if (existing + picks >= 20) {
      toast('每个设备最多 20 个应用库组 / 应用库例外，请先删除部分例外', 'error');
      return false;
    }
    set.add(id);
  } else {
    set.delete(id);
  }
  S[key] = [...set];
  const mapKey = kind === 'group' ? 'deviceGroupTargets' : 'deviceItemTargets';
  if (!S[mapKey] || typeof S[mapKey] !== 'object') S[mapKey] = {};
  if (checked) ensureDevicePickTarget(kind, id);
  else delete S[mapKey][id];
  updateDevicePickCounts(device);
  renderDeviceTargetRows(kind);
  return true;
}

function openDevicePolicyModal(device) {
  if (!device) return;
  S.editingDevice = device;
  S.deviceItemSearch = '';
  S.deviceGroupPick = [];
  S.deviceItemPick = [];
  S.deviceGroupPerItem = false;
  S.deviceItemPerItem = false;
  S.deviceGroupTargets = {};
  S.deviceItemTargets = {};
  const p = device.policy || null;
  $('#dp-name').textContent = deviceLabel(device);
  $('#dp-online').innerHTML = device.online ? '<span class="badge ok">在线</span>' : '<span class="badge">离线</span>';
  $('#dp-info').textContent = `IPv4 ${deviceIpv4Text(device) || '—'} · IPv6 ${deviceIpv6Text(device) || '—'} · MAC ${device.mac || '—'}` +
    (device.customName && device.origName && device.customName !== device.origName ? ` · 自动名称 ${device.origName}` : '');
  $('#dp-stats').textContent = `流量 ${fmtBytes(device.bytes)} · 访问目标 ${device.hostCount ?? (device.hosts || []).length} 个 · 未识别 ${device.unknownHostCount ?? 0} 个 / ${fmtBytes(device.unknownBytes || 0)}`;
  const override = Boolean(p && p.mode && p.mode !== 'follow');
  $('#dp-mode').value = override ? 'override' : 'follow';
  initTargetPickerHost('dp-target-picker', 'dp-target', deviceTargetValue(p), 'device');
  $('#dp-target-wrap').style.display = override ? '' : 'none';
  const exceptionCount = deviceExceptionCounts(device).total;
  $('#dp-delete').disabled = !p && !exceptionCount;
  const search = $('#dp-item-search');
  if (search) search.value = '';
  const defaultException = defaultDeviceExceptionTarget(device);
  initTargetPickerHost('dp-group-target-picker', 'dp-group-target', defaultException, 'exception');
  initTargetPickerHost('dp-item-target-picker', 'dp-item-target', defaultException, 'exception');
  updateDevicePresetActive();
  renderDeviceGroupSection(device);
  renderDeviceItemSection(device);
  updateDevicePickCounts(device);
  $('#device-modal').style.display = 'flex';
  setTimeout(() => $('#dp-mode')?.focus(), 30);
}
function closeDeviceModal() {
  S.editingDevice = null;
  S.deviceItemSearch = '';
  S.deviceGroupPick = [];
  S.deviceItemPick = [];
  S.deviceGroupPerItem = false;
  S.deviceItemPerItem = false;
  S.deviceGroupTargets = {};
  S.deviceItemTargets = {};
  $('#device-modal').style.display = 'none';
}
function openDeviceNameModal(device) {
  if (!device) return;
  S.renameDevice = device;
  const auto = device.origName || '';
  $('#device-name-info').textContent =
    `${device.ip || '—'} · MAC ${device.mac || '—'}` +
    (auto ? ` · 自动名称：${auto}` : '') +
    (device.customName ? ` · 自定义名称：${device.customName}` : '');
  const input = $('#device-name-input');
  input.value = device.customName || device.name || '';
  input.placeholder = auto || device.ip || '设备名称';
  $('#device-name-modal').style.display = 'flex';
  setTimeout(() => input.focus(), 30);
}
function closeDeviceNameModal() {
  S.renameDevice = null;
  $('#device-name-modal').style.display = 'none';
}
async function saveDeviceNameFromModal() {
  const device = S.renameDevice;
  if (!device) return;
  const input = $('#device-name-input');
  const typed = input.value.trim();
  const name = typed && typed === (device.origName || '') ? '' : typed;
  try {
    await api('/api/device-labels', 'PUT', { device_key: device.key, name });
    closeDeviceNameModal();
    toast(name ? `设备名称已保存：${name}` : '已恢复自动名称');
    await loadDiscovery(true);
  } catch (e) {
    if (!e.unauthorized) toast('保存设备名称失败：' + e.message, 'error');
  }
}
function updateDevicePresetActive() {
  const mode = $('#dp-mode')?.value || '';
  const target = $('#dp-target')?.value || '';
  const active = mode === 'follow' ? 'follow' : target;
  $$('#dp-presets [data-preset]').forEach((b) => {
    b.classList.toggle('active', b.dataset.preset === active);
  });
}
function applyDevicePreset(preset) {
  const mode = $('#dp-mode');
  if (!mode) return;
  if (preset === 'follow') {
    mode.value = 'follow';
    setTargetPickerValueById('dp-target', 'policy:国外');
  } else {
    mode.value = 'override';
    setTargetPickerValueById('dp-target', preset);
  }
  $('#dp-target-wrap').style.display = mode.value === 'override' ? '' : 'none';
  updateDevicePresetActive();
}
async function saveDevicePolicyFromModal(applyAfter = false) {
  const device = S.editingDevice;
  if (!device) return;
  const follow = $('#dp-mode').value !== 'override';
  const t = parseTarget($('#dp-target').value);
  const mode = follow ? 'follow' : t.target_mode;
  const outbound = follow ? ''
    : t.target_mode === 'auto_sub' ? t.target_subscription
      : (['policy', 'group', 'node'].includes(t.target_mode) ? t.target_value : '');
  const sources = devicePolicySources(device, device.policy?.sources || []);
  const macs = device.mac ? [device.mac] : (device.policy?.macs || []);
  const key = devicePolicyKey(device);
  try {
    await api('/api/device-policies/' + encodeURIComponent(key), 'PUT', {
      name: device.name || device.ip || device.key,
      sources,
      macs,
      mode,
      outbound,
    });
    closeDeviceModal();
    if (applyAfter) toast(follow ? '已设为跟随应用库，正在应用…' : '设备策略已保存，正在应用…');
    else toast(follow ? '已设为跟随应用库，记得点击“应用更改”' : '设备策略已保存，记得点击“应用更改”');
    await afterMutation();
    if (applyAfter) await applyNow(false);
  } catch (e) {
    if (!e.unauthorized) toast('保存失败：' + e.message, 'error');
  }
}
async function deleteDevicePolicyFromModal() {
  const device = S.editingDevice;
  if (!device) return;
  if (!confirm(`移除设备「${device.name || device.ip || device.key}」并清除全部策略（基础 + 应用库组例外 + 应用库例外）？`)) return;
  try {
    await api('/api/device-policies/' + encodeURIComponent(devicePolicyKey(device)), 'DELETE');
    closeDeviceModal();
    toast('已移除设备全部策略，记得点击“应用更改”');
    await afterMutation();
  } catch (e) {
    if (!e.unauthorized) toast('清除失败：' + e.message, 'error');
  }
}

function deviceExceptionSeed(device) {
  return device.policy
    || (device.groupPolicies || [])[0]
    || (device.itemPolicies || [])[0]
    || null;
}
function exceptionTargetConflict(device, targetValue) {
  const base = deviceBaseTargetValue(device);
  return Boolean(base) && base === targetValue;
}
function mergeDevicePolicies(list, additions, idKey) {
  const out = [...(list || [])];
  for (const p of additions || []) {
    const idx = out.findIndex((x) => x[idKey] === p[idKey] && x.device_key === p.device_key);
    if (idx >= 0) out[idx] = p; else out.push(p);
  }
  return out;
}
function collectDevicePickTargets(kind, device, unifiedValue, ids) {
  const perItem = kind === 'group' ? S.deviceGroupPerItem : S.deviceItemPerItem;
  const map = kind === 'group' ? S.deviceGroupTargets : S.deviceItemTargets;
  if (!perItem) {
    if (!unifiedValue) return { ok: false, message: '请选择例外目标' };
    if (exceptionTargetConflict(device, unifiedValue)) {
      return { ok: false, message: '例外目标不能与基础策略相同，请先修改基础策略或选择其他目标' };
    }
    return { ok: true, top: parseTarget(unifiedValue), targets: null };
  }
  const targets = {};
  for (const id of ids) {
    const value = map?.[id] || unifiedValue;
    if (!value) return { ok: false, message: '请为每个已选项选择目标' };
    if (exceptionTargetConflict(device, value)) {
      return { ok: false, message: '有已选项的目标与基础策略相同，请修改该目标或基础策略' };
    }
    targets[id] = parseTarget(value);
  }
  const first = targets[ids[0]] || parseTarget(unifiedValue || 'inherit');
  return { ok: true, top: first, targets };
}
async function saveDeviceGroupPolicyFromModal() {
  const device = S.editingDevice;
  if (!device) return;
  const ids = [...new Set(S.deviceGroupPick || [])];
  if (!ids.length) return toast('本层例外为可选；当前没有勾选应用库组，无需保存');
  const targetValue = $('#dp-group-target')?.value || '';
  const plan = collectDevicePickTargets('group', device, targetValue, ids);
  if (!plan.ok) return toast(plan.message, 'error');
  const key = devicePolicyKey(device);
  const seed = deviceExceptionSeed(device);
  const sources = devicePolicySources(device, seed?.sources || []);
  const macs = device.mac ? [device.mac] : (seed?.macs || []);
  try {
    const payload = {
      device_key: key,
      device_name: device.name || device.ip || key,
      category_ids: ids,
      sources,
      macs,
      target_mode: plan.top.target_mode,
      target_value: plan.top.target_value,
      target_subscription: plan.top.target_subscription,
    };
    if (plan.targets) payload.targets = plan.targets;
    const res = await api('/api/device-group-policies/bulk', 'POST', payload);
    device.groupPolicies = mergeDevicePolicies(device.groupPolicies, res.policies, 'category_id');
    S.deviceGroupPick = [];
    S.deviceGroupTargets = {};
    S.state = await api('/api/state');
    render();
    renderDeviceGroupSection(device);
    updateDevicePickCounts(device);
    toast(`应用库组例外已保存（${ids.length} 个${plan.targets ? '，逐项目标' : ''}），记得点击“应用更改”`);
  } catch (e) {
    if (!e.unauthorized) toast('保存失败：' + e.message, 'error');
  }
}
async function deleteDeviceGroupPolicyFromModal(categoryId, policyDeviceKey = '') {
  const device = S.editingDevice;
  if (!device || !categoryId) return;
  const key = policyDeviceKey || devicePolicyKey(device);
  if (!confirm(`删除应用库组例外「${categoryName(categoryId)}」？`)) return;
  try {
    await api('/api/device-group-policies?device_key=' + encodeURIComponent(key) + '&category_id=' + encodeURIComponent(categoryId), 'DELETE');
    device.groupPolicies = (device.groupPolicies || []).filter((p) => !(p.category_id === categoryId && p.device_key === key));
    S.state = await api('/api/state');
    render();
    renderDeviceGroupSection(device);
    updateDevicePickCounts(device);
    toast('应用库组例外已删除，记得点击“应用更改”');
  } catch (e) {
    if (!e.unauthorized) toast('删除失败：' + e.message, 'error');
  }
}
async function saveDeviceItemPolicyFromModal() {
  const device = S.editingDevice;
  if (!device) return;
  const ids = [...new Set(S.deviceItemPick || [])];
  if (!ids.length) return toast('本层例外为可选；当前没有勾选应用库，无需保存');
  const targetValue = $('#dp-item-target')?.value || '';
  const plan = collectDevicePickTargets('item', device, targetValue, ids);
  if (!plan.ok) return toast(plan.message, 'error');
  const key = devicePolicyKey(device);
  const seed = deviceExceptionSeed(device);
  const sources = devicePolicySources(device, seed?.sources || []);
  const macs = device.mac ? [device.mac] : (seed?.macs || []);
  try {
    const payload = {
      device_key: key,
      device_name: device.name || device.ip || key,
      item_ids: ids,
      sources,
      macs,
      target_mode: plan.top.target_mode,
      target_value: plan.top.target_value,
      target_subscription: plan.top.target_subscription,
    };
    if (plan.targets) payload.targets = plan.targets;
    const res = await api('/api/device-item-policies/bulk', 'POST', payload);
    device.itemPolicies = mergeDevicePolicies(device.itemPolicies, res.policies, 'item_id');
    S.deviceItemPick = [];
    S.deviceItemTargets = {};
    S.state = await api('/api/state');
    render();
    renderDeviceItemSection(device);
    updateDevicePickCounts(device);
    toast(`应用例外已保存（${ids.length} 个${plan.targets ? '，逐项目标' : ''}），记得点击“应用更改”`);
  } catch (e) {
    if (!e.unauthorized) toast('保存失败：' + e.message, 'error');
  }
}
async function deleteDeviceItemPolicyFromModal(itemId, policyDeviceKey = '') {
  const device = S.editingDevice;
  if (!device || !itemId) return;
  const key = policyDeviceKey || devicePolicyKey(device);
  const item = (S.catalog?.items || []).find((it) => it.id === itemId);
  if (!confirm(`删除应用库例外「${item?.name || itemId}」？`)) return;
  try {
    await api('/api/device-item-policies?device_key=' + encodeURIComponent(key) + '&item_id=' + encodeURIComponent(itemId), 'DELETE');
    device.itemPolicies = (device.itemPolicies || []).filter((p) => !(p.item_id === itemId && p.device_key === key));
    S.state = await api('/api/state');
    render();
    renderDeviceItemSection(device);
    updateDevicePickCounts(device);
    toast('应用库例外已删除，记得点击“应用更改”');
  } catch (e) {
    if (!e.unauthorized) toast('删除失败：' + e.message, 'error');
  }
}

async function updateDeviceExceptionTargetFromRow(kind, el) {
  const device = S.editingDevice;
  if (!device) return;
  const row = el.closest('.list-item');
  const targetSelect = row?.querySelector('.dp-ex-target');
  const targetValue = targetSelect?.value || '';
  const id = kind === 'group' ? el.dataset.categoryId : el.dataset.itemId;
  if (!id) return;
  if (exceptionTargetConflict(device, targetValue)) {
    return toast('例外目标不能与基础策略相同，请先修改基础策略或选择其他目标', 'error');
  }
  const t = parseTarget(targetValue);
  const key = el.dataset.deviceKey || devicePolicyKey(device);
  const seed = deviceExceptionSeed(device);
  const sources = devicePolicySources(device, seed?.sources || []);
  const macs = device.mac ? [device.mac] : (seed?.macs || []);
  const isGroup = kind === 'group';
  const payload = {
    device_key: key,
    device_name: device.name || device.ip || key,
    sources,
    macs,
    target_mode: t.target_mode,
    target_value: t.target_value,
    target_subscription: t.target_subscription,
  };
  if (isGroup) payload.category_ids = [id];
  else payload.item_ids = [id];
  try {
    const res = await api(isGroup ? '/api/device-group-policies/bulk' : '/api/device-item-policies/bulk', 'POST', payload);
    if (isGroup) device.groupPolicies = mergeDevicePolicies(device.groupPolicies, res.policies, 'category_id');
    else device.itemPolicies = mergeDevicePolicies(device.itemPolicies, res.policies, 'item_id');
    S.state = await api('/api/state');
    render();
    if (isGroup) renderDeviceGroupSection(device);
    else renderDeviceItemSection(device);
    updateDevicePickCounts(device);
    toast(isGroup ? '应用库组例外目标已更新，记得点击“应用更改”' : '应用例外目标已更新，记得点击“应用更改”');
  } catch (e) {
    if (!e.unauthorized) toast('更新失败：' + e.message, 'error');
  }
}

function openAddDeviceModal() {
  $('#ad-name').value = '';
  $('#ad-ip').value = '';
  $('#ad-mac').value = '';
  $('#add-device-modal').style.display = 'flex';
  setTimeout(() => $('#ad-ip')?.focus(), 30);
}
function closeAddDeviceModal() {
  $('#add-device-modal').style.display = 'none';
}
async function saveAddDeviceFromModal() {
  const name = $('#ad-name').value.trim();
  const ip = $('#ad-ip').value.trim();
  const mac = $('#ad-mac').value.trim();
  if (!ip) return toast('请填写局域网 IPv4', 'error');
  setBusy(true, '正在登记设备与基础策略…');
  try {
    const res = await api('/api/devices/register', 'POST', { name, ip, mac });
    closeAddDeviceModal();
    toast(res.created ? '设备已添加，基础策略默认全部国内；第二、三层例外为可选，可直接关闭弹窗' : '设备已登记，已保留原有基础策略');
    await afterMutation();
    const device = (S.discovery?.devices || []).find((dv) => dv.key === res.device_key
      || dv.policy?.device_key === res.device_key
      || (dv.ipv4s || []).includes(ip));
    if (device) {
      openDevicePolicyModal(device);
    } else if (res.policy) {
      // The discovery refresh may still be in flight. Open the modal with the
      // registered device so the user can directly configure layers 2 and 3.
      openDevicePolicyModal({
        key: res.device_key, ip, mac: res.policy.macs?.[0] || mac,
        name: name || res.policy.name || ip, origName: '', customName: '',
        online: false, bytes: 0, hostCount: 0, unknownHostCount: 0, unknownBytes: 0,
        ipv4s: [ip], ipv6: '', ipv6s: [],
        ipv6Globals: (res.policy.sources || []).filter((s) => String(s).includes(':'))
          .map((s) => String(s).replace(/\/128$/, '')),
        hosts: [], policy: res.policy, policyKey: res.device_key,
        groupPolicies: [], itemPolicies: [], managedOnly: true,
      });
    } else {
      toast('设备已添加，但发现页尚未返回该设备；请刷新后重试', 'error');
    }
  } catch (e) {
    if (!e.unauthorized) toast('添加失败：' + e.message, 'error');
  } finally {
    setBusy(false);
  }
}

function closeLookup() {
  S.lookup = null;
  const el = $('#lookup-modal');
  if (el) el.style.display = 'none';
}
function renderLookup() {
  const body = $('#lookup-body');
  if (!body) return;
  const st = S.lookup;
  if (!st) { body.innerHTML = ''; return; }
  $('#lookup-title').textContent = isIpHost(st.host) ? 'IP 反查域名' : '域名关联 IP 查询';
  if (st.loading) {
    body.innerHTML = `<div class="row"><span class="spinner"></span> 正在查询 DNS 历史与实时解析…</div>`;
    return;
  }
  if (st.error) {
    body.innerHTML = `<div class="banner danger">查询失败：${esc(st.error)}</div>`;
    return;
  }
  const d = st.data || {};
  const isIp = isIpHost(st.host);
  const hostMap = new Map((S.discovery?.hosts || []).map((x) => [x.host, x]));
  const hostTraffic = (h) => {
    const hit = hostMap.get(h);
    return hit ? `最近一周流量 ${fmtBytes(hit.bytes)} · ${hit.conns || 0} 连接` : '';
  };
  const items = isIp ? (d.domains || []) : (d.ips || []);
  let html = `<div class="lookup-head"><div><span class="badge">${isIp ? 'IP' : '域名'}</span> <strong class="mono">${esc(st.host)}</strong></div><div class="small muted">${esc(hostTraffic(st.host))}</div></div>`;
  if (d.from) html += `<p class="hint">历史匹配窗口：${esc(fmtTime(d.from))} 至今${d.clearedAt ? '（已一键清空，按清空后的起点）' : ''}。</p>`;
  if (!items.length) {
    html += `<div class="empty">没有找到关联记录${d.liveError ? `（实时解析：${esc(d.liveError)}）` : ''}</div>`;
  } else {
    html += `<div class="lookup-list">`;
    for (const it of items) {
      const val = isIp ? it.domain : it.ip;
      const flags = [];
      if (it.live) flags.push('<span class="badge ok">实时</span>');
      if (it.history) flags.push('<span class="badge">DNS 历史</span>');
      const traffic = hostTraffic(val);
      html += `<div class="lookup-item">
        <div class="lookup-value"><span class="mono">${esc(val)}</span></div>
        <div class="lookup-meta">${flags.join(' ')}${it.lastSeen ? `<span class="muted small">最近 ${esc(fmtTime(it.lastSeen))}</span>` : ''}${traffic ? `<span class="muted small">${esc(traffic)}</span>` : ''}</div>
        <div class="lookup-action">${lookupButton(val)}</div>
      </div>`;
    }
    html += `</div>`;
    if (d.liveError && !items.some((x) => x.live)) {
      html += `<p class="hint">实时解析未返回结果：${esc(d.liveError)}。历史记录来自路由器 DNS 查询日志。</p>`;
    }
  }
  html += `<p class="hint">数据来源：路由器 DNS 查询日志（历史，受 /tmp/privacy-panel-dns.log 轮转限制）+ 路由器实时 DNS 解析 / PTR。点击结果上的按钮可继续关联查询。</p>`;
  body.innerHTML = html;
}
async function openLookup(host) {
  const h = String(host || '').trim();
  if (!h) return;
  S.lookup = { host: h, loading: true, error: null, data: null };
  $('#lookup-modal').style.display = 'flex';
  renderLookup();
  try {
    const data = await api('/api/discovery/lookup?host=' + encodeURIComponent(h) + '&hours=720');
    if (!S.lookup || S.lookup.host !== h) return;
    S.lookup.loading = false;
    S.lookup.data = data;
  } catch (e) {
    if (S.lookup && S.lookup.host === h) {
      S.lookup.loading = false;
      S.lookup.error = e.message || String(e);
    }
  }
  if (S.lookup && S.lookup.host === h) renderLookup();
}

function accessQueryString(offset) {
  const a = S.access;
  const params = new URLSearchParams();
  if (a.deviceKey) params.set('device_key', a.deviceKey);
  if (a.sourceIp) params.set('source_ip', a.sourceIp);
  params.set('hours', '720');
  params.set('limit', String(a.limit || 50));
  params.set('offset', String(offset || 0));
  if (a.q) params.set('q', a.q);
  return params.toString();
}
async function openDeviceAccess(deviceKey, deviceName, sourceIp) {
  S.access = {
    deviceKey: String(deviceKey || ''),
    deviceName: String(deviceName || ''),
    sourceIp: String(sourceIp || ''),
    q: '',
    limit: 50,
    offset: 0,
    sessions: [],
    total: 0,
    loading: true,
    error: '',
    at: '',
    from: '',
    seq: 0,
  };
  const input = $('#access-search');
  if (input) input.value = '';
  $('#access-modal').style.display = 'flex';
  renderDeviceAccessModal();
  await loadDeviceAccess(0);
}
function closeDeviceAccess() {
  S.access = null;
  const modal = $('#access-modal');
  if (modal) modal.style.display = 'none';
}
async function loadDeviceAccess(offset = 0) {
  const a = S.access;
  if (!a) return;
  a.offset = Math.max(0, Number(offset) || 0);
  a.loading = true;
  a.error = '';
  a.seq = (a.seq || 0) + 1;
  const seq = a.seq;
  renderDeviceAccessModal();
  try {
    const data = await api('/api/discovery/access?' + accessQueryString(a.offset));
    if (!S.access || S.access.seq !== seq) return;
    S.access.sessions = data.sessions || [];
    S.access.total = Number(data.total) || 0;
    S.access.at = data.at || '';
    S.access.from = data.from || '';
    S.access.loading = false;
    S.access.error = '';
    renderDeviceAccessModal();
  } catch (e) {
    if (!S.access || S.access.seq !== seq) return;
    S.access.loading = false;
    S.access.error = e.message || '加载失败';
    renderDeviceAccessModal();
  }
}
function renderDeviceAccessModal() {
  const a = S.access;
  if (!a) return;
  const title = $('#access-title');
  if (title) title.textContent = `最近访问（30天） · ${a.deviceName || '设备'}`;
  const summary = $('#access-summary');
  if (summary) {
    const from = a.from ? fmtTime(a.from) : '—';
    summary.innerHTML = `<div class="between"><div><strong>${esc(a.deviceName || '设备')}</strong> <span class="badge">30 天</span>
      <div class="small muted mono">IP ${esc(a.sourceIp || '—')}</div></div>
      <div class="row"><span class="badge">${a.total} 条采样会话</span><span class="badge">每 5 秒采样</span>${a.at ? `<span class="badge">更新 ${esc(fmtTime(a.at))}</span>` : ''}</div></div>
      <p class="hint" style="margin:6px 0 0">统计窗口：${esc(from)} 至今；列表按最后活动时间倒序，包含当前仍在活动的连接。</p>`;
  }
  const page = Math.floor(a.offset / a.limit) + 1;
  const pages = Math.max(1, Math.ceil(a.total / a.limit));
  const count = $('#access-count');
  if (count) count.textContent = a.total ? `第 ${page} / ${pages} 页 · 共 ${a.total} 条` : (a.loading ? '加载中…' : '没有记录');
  const table = $('#access-table');
  if (table) {
    if (a.loading && !a.sessions.length) {
      table.innerHTML = `<div class="row"><span class="spinner"></span> 正在读取最近访问…</div>`;
    } else if (a.error) {
      table.innerHTML = `<div class="banner danger">加载失败：${esc(a.error)}</div>`;
    } else if (!a.sessions.length) {
      table.innerHTML = `<div class="empty">最近 30 天没有该设备的连接会话</div>`;
    } else {
      let html = `<div class="table-wrap" style="max-height:58vh"><table><thead><tr>
        <th>域名 / 目标</th><th>开始</th><th>结束</th><th>时长</th><th>流量</th><th>网络</th><th>规则</th><th>操作</th>
      </tr></thead><tbody>`;
      for (const s of a.sessions) {
        const host = s.host || s.destinationIp || '';
        const end = s.active ? '<span class="badge ok">当前活动</span>' : (s.closedAt ? esc(fmtTime(s.closedAt)) : '<span class="badge">已结束</span>');
        html += `<tr>
          <td class="mono">${esc(host || '—')}${s.destinationIp && s.host && s.destinationIp !== s.host ? `<div class="small muted">${esc(s.destinationIp)}</div>` : ''}</td>
          <td class="mono">${esc(fmtTime(s.startAt))}</td>
          <td class="mono">${end}</td>
          <td>${esc(fmtDuration(s.durationMs))}</td>
          <td>${fmtBytes(s.bytes)}<div class="small muted">↑ ${fmtBytes(s.upload)} · ↓ ${fmtBytes(s.download)}</div></td>
          <td class="small">${esc(s.network || '—')}</td>
          <td class="small">${esc(s.rule || '—')}</td>
          <td>${host ? lookupButton(host) : ''}</td>
        </tr>`;
      }
      html += `</tbody></table></div>`;
      table.innerHTML = html;
    }
  }
  const pager = $('#access-pager');
  if (pager) {
    pager.innerHTML = `<span class="muted small">第 ${page} / ${pages} 页</span><div class="row">
      <button class="btn small" data-action="access-prev" ${a.loading || a.offset <= 0 ? 'disabled' : ''}>上一页</button>
      <button class="btn small" data-action="access-next" ${a.loading || a.offset + a.limit >= a.total ? 'disabled' : ''}>下一页</button>
    </div>`;
  }
}

/* ----------------------------- actions ----------------------------- */

async function applyNow(force = false) {
  if (S.state?.activeEngine && S.state.activeEngine !== 'openbox') {
    return toast('当前数据面不是 OpenBox，OpenBox 规则暂不可应用；请等待多引擎切换适配器接入', 'error');
  }
  if (!force && !(S.state?.pending || S.state?.drift)) return toast('没有需要应用的更改');
  if (!confirm('应用会重启 OpenBox 内核（约 5–10 秒），期间网络可能短暂中断。\n\n确定继续？')) return;
  setBusy(true, '正在应用并重启 OpenBox 内核…');
  try {
    const res = await api('/api/apply', 'POST', { force });
    if (res.result?.noop) toast('没有需要应用的更改');
    else {
      const s = res.result?.summary || {};
      toast(`已应用：${s.routeRules ?? 0} 条路由规则、${s.dnsRules ?? 0} 条 DNS 规则、${s.nodesAdded ?? 0} 个按需节点`);
    }
    S.discovery = null; S.discoveryLive = null; S.fallback = null; S.proxies = null; S.snapshots = null; S.audit = null;
    await loadCore();
    await openTab(S.tab, true);
  } catch (e) {
    if (!e.unauthorized) toast('应用失败：' + e.message, 'error');
    try { await loadCore(); render(); } catch {}
  } finally {
    setBusy(false);
  }
}
async function importEngine(engine) {
  const name = engineLabel(engine);
  if (engine === 'openbox' && S.state?.activeEngine && S.state.activeEngine !== 'openbox') {
    return toast('当前数据面不是 OpenBox，暂不可导入到 OpenBox', 'error');
  }
  const messages = {
    openbox: '将把当前应用库 / 设备策略应用到 OpenBox；有变更时会重启内核（约 5–10 秒）。\n\n确定继续？',
    openclash: '将生成 OpenClash 托管规则文件并安装自定义覆写钩子，下次 OpenClash 启动时自动注入。\n不会启用、启动或切换 OpenClash。\n\n确定继续？',
    passwall: '将创建 / 更新 Passwall 的 splm 分流节点和规则。\n不会修改全局主节点，也不会启用或启动 Passwall。\n\n确定继续？',
    shadowsocksr: '将把规则按“代理 / 直连 / 拒绝”三类写入 SSR Plus+ 的 black / white / deny 列表托管区块。\nSSR 经典规则不支持多策略分组，部分 IP / 端口 / 设备规则会跳过。\n不会启用或启动 SSR Plus+。\n\n确定继续？',
  };
  if (!confirm(messages[engine] || `将当前规则导入到 ${name}，确定继续？`)) return;
  setBusy(true, `正在导入规则到 ${name}…`);
  try {
    const res = await api('/api/import-engine', 'POST', { engine });
    const imp = res.import || {};
    const msg = imp.summary || `已导入到 ${name}`;
    toast(imp.warnings?.length ? `${msg}（${imp.warnings.length} 条提醒）` : msg);
    S.discovery = null; S.discoveryLive = null; S.fallback = null; S.proxies = null; S.snapshots = null; S.audit = null;
    await loadCore();
    await openTab(S.tab, true);
  } catch (e) {
    if (!e.unauthorized) toast('导入失败：' + e.message, 'error');
    try { await loadCore(); render(); } catch {}
  } finally {
    setBusy(false);
  }
}
async function syncOpenBoxGroups() {
  if (S.state?.activeEngine === 'conflict') {
    return toast('检测到多个代理引擎同时运行，暂不可同步分组', 'error');
  }
  if (S.state?.activeEngine && S.state.activeEngine !== 'openbox') {
    return toast('当前数据面不是 OpenBox，暂不可同步分组', 'error');
  }
  if (!confirm('把当前 OpenBox 的分组、分组成员和默认选点写入 OpenClash、PassWall、ShadowSocksR Plus+？\n\n只写配置，不会启用、启动或切换任何代理引擎，也不会修改它们的全局主节点。')) return;
  setBusy(true, '正在同步 OpenBox 分组与选点…');
  try {
    const res = await api('/api/sync-openbox-groups', 'POST', {});
    const report = res.report || {};
    toast(report.summary || '已同步 OpenBox 分组与选点');
    S.state = null;
    await loadCore();
    await openTab(S.tab, true);
  } catch (e) {
    if (!e.unauthorized) toast('同步失败：' + e.message, 'error');
    try { await loadCore(); render(); } catch {}
  } finally {
    setBusy(false);
  }
}
async function rollbackSnapshot(id) {
  if (S.state?.activeEngine && S.state.activeEngine !== 'openbox') {
    return toast('当前数据面不是 OpenBox，暂不可回滚 OpenBox 配置；请等待多引擎切换适配器接入', 'error');
  }
  if (!confirm(`回滚到快照 #${id}？将恢复该快照的 OpenBox 配置（redirect/TUN）并重启内核，当前状态会另存为 undo 快照。`)) return;
  setBusy(true, '正在回滚并重启 OpenBox 内核…');
  try {
    await api('/api/rollback', 'POST', { snapshotId: Number(id) });
    toast('已回滚');
    S.discovery = null; S.discoveryLive = null; S.fallback = null; S.proxies = null; S.snapshots = null; S.audit = null;
    await loadCore();
    await openTab(S.tab, true);
  } catch (e) {
    if (!e.unauthorized) toast('回滚失败：' + e.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleAction(action, el) {
  switch (action) {
    case 'tab': await openTab(el.dataset.tab); break;
    case 'refresh': {
      if (S.tab === 'discovery' && discoveryIsCleared()) {
        try {
          await api('/api/discovery/clear', 'POST', { restore: true });
        } catch (e) {
          if (!e.unauthorized) toast('恢复统计失败：' + e.message, 'error');
        }
      }
      S.discovery = null; S.discoveryLive = null; S.fallback = null; S.proxies = null; S.snapshots = null; S.audit = null;
      try { await loadCore(); await openTab(S.tab, true); } catch (e) { if (!e.unauthorized) toast(e.message, 'error'); }
      break;
    }
    case 'apply': await applyNow(false); break;
    case 'fallback-toggle-github': {
      try {
        const r = await api('/api/github-accel/enabled', 'POST', { enabled: !S.fallback?.github?.enabled });
        S.fallback = r;
        await loadCore();
        render();
        toast(r.github?.enabled ? '已启用 GitHub 专用兜底（待应用路由）' : '已停用 GitHub 专用兜底（待应用路由）');
      } catch (e) {
        if (!e.unauthorized) toast('保存 GitHub 兜底失败：' + e.message, 'error');
      }
      break;
    }
    case 'fallback-github-auto': {
      try {
        const r = await api('/api/github-accel/select', 'POST', { mode: 'auto' });
        S.fallback = r;
        await loadCore();
        render();
        toast('已切回自动按延迟选择');
      } catch (e) {
        if (!e.unauthorized) toast('切换自动选择失败：' + e.message, 'error');
      }
      break;
    }
    case 'fallback-github-select': {
      try {
        const r = await api('/api/github-accel/select', 'POST', { mode: 'manual', id: el.dataset.id || '' });
        S.fallback = r;
        await loadCore();
        render();
        toast('已固定 GitHub 加速方案（待应用路由）');
      } catch (e) {
        if (!e.unauthorized) toast('切换方案失败：' + e.message, 'error');
      }
      break;
    }
    case 'fallback-github-refresh': {
      if (S.busy) break;
      setBusy(true, '正在全网获取 GitHub hosts 源并测速，约需 10–30 秒…');
      try {
        const r = await api('/api/github-accel/refresh', 'POST', { force: true });
        S.fallback = r;
        await loadCore();
        toast('GitHub 加速源已刷新并重新排名');
      } catch (e) {
        if (!e.unauthorized) toast('测速失败：' + e.message, 'error');
        try { S.fallback = await api('/api/fallback'); } catch {}
      } finally {
        setBusy(false);
        render();
      }
      break;
    }
    case 'import-engine': await importEngine(el.dataset.engine); break;
    case 'sync-openbox-groups': await syncOpenBoxGroups(); break;
    case 'force-apply': await applyNow(true); break;
    case 'logout': {
      try { await api('/api/logout', 'POST', {}); } catch {}
      clearToken();
      showLogin();
      break;
    }
    case 'add-item': openItemModal(); break;
    case 'edit-item': {
      const item = (S.catalog?.items || []).find((x) => x.id === el.dataset.id);
      if (item) openItemModal(item);
      break;
    }
    case 'delete-item': {
      const item = (S.catalog?.items || []).find((x) => x.id === el.dataset.id);
      if (!item) break;
      if (!confirm(`删除应用「${item.name}」？`)) break;
      try {
        await api('/api/items/' + encodeURIComponent(item.id), 'DELETE');
        toast('已删除');
        await afterMutation();
      } catch (e) { if (!e.unauthorized) toast('删除失败：' + e.message, 'error'); }
      break;
    }
    case 'toggle-item': {
      const item = (S.catalog?.items || []).find((x) => x.id === el.dataset.id);
      if (!item) break;
      const enabled = item.enabled === 0 || item.enabled === false;
      try {
        await api('/api/items/' + encodeURIComponent(item.id), 'PATCH', { enabled });
        await afterMutation();
      } catch (e) { if (!e.unauthorized) toast('操作失败：' + e.message, 'error'); }
      break;
    }
    case 'toggle-favorite': {
      const item = (S.catalog?.items || []).find((x) => x.id === el.dataset.id);
      if (!item) break;
      const favorite = !(item.favorite === 1 || item.favorite === true);
      try {
        await api('/api/items/' + encodeURIComponent(item.id), 'PATCH', { favorite });
        toast(favorite ? '已标记为本人常用（仍保留当前子分组）' : '已取消本人常用标记');
        await afterMutation();
      } catch (e) { if (!e.unauthorized) toast('操作失败：' + e.message, 'error'); }
      break;
    }
    case 'rename-category': await renameCategory(el.dataset.id); break;
    case 'category-target-open': openCategoryTargetModal(el.dataset.id); break;
    case 'category-target-close':
    case 'category-target-cancel': closeCategoryTargetModal(); break;
    case 'category-target-save': await saveCategoryTargetFromModal(); break;
    case 'delete-category': openDeleteCategory(el.dataset.id); break;
    case 'category-delete-close':
    case 'category-delete-cancel': closeDeleteCategory(); break;
    case 'category-delete-confirm': await confirmDeleteCategory(); break;
    case 'bulk-migrate-open': openBulkMigrate(); break;
    case 'bulk-migrate-close':
    case 'bulk-migrate-cancel': closeBulkMigrate(); break;
    case 'bulk-migrate-confirm': await confirmBulkMigrate(); break;
    case 'add-category': {
      const name = prompt('新分类名称：');
      if (!name || !name.trim()) break;
      try {
        await api('/api/categories', 'POST', { name: name.trim(), icon: '🧩', color: '#5b8cff' });
        toast('已添加分类');
        await afterMutation();
      } catch (e) { if (!e.unauthorized) toast('添加失败：' + e.message, 'error'); }
      break;
    }
    case 'add-subcategory': {
      const parentId = el.dataset.parent || '';
      const parent = (S.catalog?.categories || []).find((c) => c.id === parentId);
      if (!parent) break;
      const name = prompt(`在「${parent.name}」下新增子分组名称（例如：国内-购物）：`);
      if (!name || !name.trim()) break;
      const siblings = (S.catalog?.categories || []).filter((c) => c.parent_id === parentId);
      const sort = siblings.reduce((m, c) => Math.max(m, Number(c.sort) || 0), Number(parent.sort) || 0) + 1;
      try {
        const res = await api('/api/categories', 'POST', {
          name: name.trim(),
          parent_id: parentId,
          icon: '🧩',
          color: parent.color || '#e64545',
          sort,
        });
        S.categoryFilter = parentId;
        S.subcategoryFilter = res.category?.id || 'all';
        toast('已添加子分组');
        await afterMutation();
      } catch (e) { if (!e.unauthorized) toast('添加子分组失败：' + e.message, 'error'); }
      break;
    }
    case 'filter': {
      S.categoryFilter = el.dataset.category || 'all';
      S.subcategoryFilter = el.dataset.sub || 'all';
      render();
      break;
    }
    case 'add-host': {
      const host = el.dataset.host || '';
      if (!host) break;
      closeLookup();
      const isIp = isIpHost(host);
      const wanted = isIp ? '未定义IP归集' : '未定义域名归集';
      const collectionCat = (S.catalog?.categories || [])
        .find((c) => String(c.name || '').replace(/\s+/g, '').toLowerCase() === wanted.toLowerCase());
      if (isIp) {
        const v6 = host.includes(':');
        openItemModal(null, {
          name: host,
          category_id: collectionCat?.id || '',
          icon: '🧩',
          rules: [{ type: 'ipCidr', value: host + (v6 ? '/128' : '/32') }],
          target: 'policy:国内',
        });
      } else {
        openItemModal(null, {
          name: host,
          category_id: collectionCat?.id || '',
          icon: '🧩',
          rules: [{ type: 'domain', value: host }],
          target: 'policy:国内',
        });
      }
      break;
    }
    case 'ai-search': await aiStartSearch(); break;
    case 'ai-save': await aiSaveToLibrary(el.dataset.mode || 'library'); break;
    case 'toggle-discovery-auto': {
      S.discoveryAuto = !S.discoveryAuto;
      try { localStorage.setItem('splm_discovery_auto', S.discoveryAuto ? '1' : '0'); } catch {}
      render();
      if (S.discoveryAuto) discoveryAutoTick();
      break;
    }
    case 'load-discovery': {
      if (el.dataset.restore === '1') {
        try {
          await api('/api/discovery/clear', 'POST', { restore: true });
        } catch (e) {
          if (!e.unauthorized) toast('恢复统计失败：' + e.message, 'error');
          break;
        }
      }
      await loadDiscovery(el.dataset.refresh === '1');
      break;
    }
    case 'collection-run': {
      try {
        const r = await api('/api/collection/run', 'POST', {});
        const res = r.result || {};
        toast(`自动归集完成：IP +${Number(res.addedIp || 0)}，域名 +${Number(res.addedDomain || 0)}，跳过 ${Number(res.skipped || 0)}`);
        await loadCore();
        await loadDiscovery(true);
        render();
      } catch (e) {
        if (!e.unauthorized) toast('自动归集失败：' + e.message, 'error');
      }
      break;
    }
    case 'collection-toggle': {
      try {
        const enabled = !(S.discovery?.autoCollect?.enabled !== false);
        const r = await api('/api/collection/enabled', 'POST', { enabled });
        if (S.discovery) S.discovery.autoCollect = r.autoCollect;
        render();
        toast(r.autoCollect?.enabled ? '已启用自动归集' : '已停用自动归集');
      } catch (e) {
        if (!e.unauthorized) toast('切换自动归集失败：' + e.message, 'error');
      }
      break;
    }
    case 'collection-open': {
      const wanted = el.dataset.kind === 'domain' ? '未定义域名归集' : '未定义IP归集';
      const cat = (S.catalog?.categories || [])
        .find((c) => String(c.name || '').replace(/\s+/g, '').toLowerCase() === wanted.toLowerCase());
      if (!cat) { toast('未找到归集分组', 'error'); break; }
      S.categoryFilter = cat.parent_id || 'all';
      S.subcategoryFilter = cat.id;
      await openTab('library');
      break;
    }
    case 'collection-ai-run': {
      try {
        const r = await api('/api/collection-ai/run', 'POST', {});
        if (S.discovery) S.discovery.collectionAi = r.collectionAi;
        render();
        toast('已开始月度 AI 分析，完成后会在本卡片显示结果');
        pollCollectionAiJob(r.job?.id);
      } catch (e) {
        if (!e.unauthorized) toast('启动月度 AI 失败：' + e.message, 'error');
      }
      break;
    }
    case 'collection-ai-toggle': {
      try {
        const enabled = !(S.discovery?.collectionAi?.enabled !== false);
        const r = await api('/api/collection-ai/enabled', 'POST', { enabled });
        if (S.discovery) S.discovery.collectionAi = r.collectionAi;
        render();
        toast(r.collectionAi?.enabled ? '已启用月度 AI' : '已停用月度 AI');
      } catch (e) {
        if (!e.unauthorized) toast('切换月度 AI 失败：' + e.message, 'error');
      }
      break;
    }
    case 'sort': {
      const scope = ['unknown', 'devices', 'live'].includes(el.dataset.scope)
        ? el.dataset.scope : 'conns';
      const key = el.dataset.key || '';
      const st = sortState(scope);
      if (st.key === key) st.dir = st.dir === 'asc' ? 'desc' : 'asc';
      else {
        st.key = key;
        st.dir = isDescSortKey(key) ? 'desc' : 'asc';
      }
      render();
      break;
    }
    case 'clear-discovery-filter': {
      const scope = el.dataset.scope || '';
      if (scope) S.discoveryFilters[scope] = '';
      render();
      break;
    }
    case 'open-access': {
      await openDeviceAccess(el.dataset.key || '', el.dataset.name || '', el.dataset.ip || '');
      break;
    }
    case 'access-close': closeDeviceAccess(); break;
    case 'access-search': {
      if (!S.access) break;
      S.access.q = String($('#access-search')?.value || '').trim();
      await loadDeviceAccess(0);
      break;
    }
    case 'access-refresh': {
      if (S.access) await loadDeviceAccess(S.access.offset);
      break;
    }
    case 'access-prev': {
      if (S.access) await loadDeviceAccess(Math.max(0, S.access.offset - S.access.limit));
      break;
    }
    case 'access-next': {
      if (S.access) await loadDeviceAccess(S.access.offset + S.access.limit);
      break;
    }
    case 'lookup-host': {
      await openLookup(el.dataset.host || '');
      break;
    }
    case 'lookup-close': {
      closeLookup();
      break;
    }
    case 'device-preset': {
      applyDevicePreset(el.dataset.preset || '');
      break;
    }
    case 'device-save-apply': {
      await saveDevicePolicyFromModal(true);
      break;
    }
    case 'discovery-clear': {
      if (!confirm('一键清空发现页统计？\n\n只影响本面板：清空时间点之前的流量不再显示，从下一整点开始继续统计；不会删除 OpenBox 原始流量数据。\n\n清空状态下，卡片上的“重新统计”会变成“恢复并重新统计”，顶栏“刷新”也会恢复完整窗口；也可以直接点“恢复统计”。')) break;
      try {
        const r = await api('/api/discovery/clear', 'POST', { restore: false });
        toast(`已清空，将从 ${fmtTime(r.resumeAt)} 起重新统计`);
        await loadDiscovery(true);
      } catch (e) { if (!e.unauthorized) toast('清空失败：' + e.message, 'error'); }
      break;
    }
    case 'discovery-restore': {
      if (!confirm('恢复显示清空前的统计数据？')) break;
      try {
        await api('/api/discovery/clear', 'POST', { restore: true });
        toast('已恢复完整统计窗口');
        await loadDiscovery(true);
      } catch (e) { if (!e.unauthorized) toast('恢复失败：' + e.message, 'error'); }
      break;
    }
    case 'rebuild-index': {
      if (!confirm('重建识别库？会读取 GeoSite / 策略规则集，可能需要几秒钟。')) break;
      try {
        const r = await api('/api/index/refresh', 'POST', {});
        toast(`识别库已重建：${r.policies ?? 0} 个策略、${r.items ?? 0} 个应用`);
        await loadDiscovery(true);
      } catch (e) { if (!e.unauthorized) toast('重建失败：' + e.message, 'error'); }
      break;
    }
    case 'load-nodes': {
      await loadProxies();
      render();
      break;
    }
    case 'edit-device-policy': {
      const device = (S.discovery?.devices || []).find((d) => d.key === el.dataset.key);
      if (device) openDevicePolicyModal(device);
      break;
    }
    case 'add-device-open': openAddDeviceModal(); break;
    case 'add-device-close':
    case 'add-device-cancel': closeAddDeviceModal(); break;
    case 'add-device-save': await saveAddDeviceFromModal(); break;
    case 'rename-device': {
      const device = (S.discovery?.devices || []).find((d) => d.key === el.dataset.key);
      if (device) openDeviceNameModal(device);
      break;
    }
    case 'device-name-close':
    case 'device-name-cancel': closeDeviceNameModal(); break;
    case 'device-name-save': await saveDeviceNameFromModal(); break;
    case 'device-modal-close':
    case 'device-modal-cancel': closeDeviceModal(); break;
    case 'device-save': await saveDevicePolicyFromModal(); break;
    case 'device-delete': await deleteDevicePolicyFromModal(); break;
    case 'device-group-save': await saveDeviceGroupPolicyFromModal(); break;
    case 'device-group-update': await updateDeviceExceptionTargetFromRow('group', el); break;
    case 'device-group-delete': await deleteDeviceGroupPolicyFromModal(el.dataset.categoryId, el.dataset.deviceKey || ''); break;
    case 'device-item-save': await saveDeviceItemPolicyFromModal(); break;
    case 'device-item-update': await updateDeviceExceptionTargetFromRow('item', el); break;
    case 'device-item-delete': await deleteDeviceItemPolicyFromModal(el.dataset.itemId, el.dataset.deviceKey || ''); break;
    case 'device-pick-remove': {
      const kind = el.dataset.kind === 'group' ? 'group' : 'item';
      const id = el.dataset.id || '';
      const pickClass = kind === 'group' ? '.dp-group-check' : '.dp-item-check';
      const cb = $$(pickClass).find((x) => x.dataset.id === id);
      if (cb) cb.checked = false;
      if (id) handleDevicePickChange(kind, id, false);
      break;
    }
    case 'rollback': await rollbackSnapshot(el.dataset.id); break;
    case 'modal-close':
    case 'modal-cancel': closeModal(); break;
    case 'modal-save': await saveItemFromModal(); break;
    case 'add-rule': addRuleRow(); break;
    case 'remove-rule': {
      const row = el.closest('.rule-row');
      if (row) row.remove();
      break;
    }
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (!action) return;
  if (el.disabled) return;
  handleAction(action, el).catch((err) => {
    if (!err.unauthorized) toast(err.message || String(err), 'error');
  });
});
document.addEventListener('change', (e) => {
  if (!e.target.matches('[data-rule-type]')) return;
  const row = e.target.closest('.rule-row');
  if (!row) return;
  const input = row.querySelector('[data-rule-value]');
  if (input) input.placeholder = RULE_PLACEHOLDER[e.target.value] || '';
});
document.addEventListener('change', (e) => {
  if (e.target.id !== 'dp-mode') return;
  const wrap = document.getElementById('dp-target-wrap');
  if (wrap) wrap.style.display = e.target.value === 'follow' ? 'none' : '';
  updateDevicePresetActive();
});
document.addEventListener('change', (e) => {
  if (e.target.id !== 'f-category') return;
  updateFavoriteVisibility();
});
document.addEventListener('change', (e) => {
  if (e.target.id !== 'dp-target') return;
  updateDevicePresetActive();
});
document.addEventListener('input', (e) => {
  if (e.target.id !== 'dp-item-search') return;
  S.deviceItemSearch = e.target.value;
  if (S.editingDevice) renderDeviceItemSection(S.editingDevice);
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'ai-query') S.aiQuery = e.target.value;
  else if (e.target.id === 'ai-name' && S.aiForm) S.aiForm.name = e.target.value;
});
document.addEventListener('change', (e) => {
  if (!S.aiForm) return;
  const target = e.target;
  switch (target.id) {
    case 'ai-name': S.aiForm.name = target.value; break;
    case 'ai-category': S.aiForm.categoryId = target.value; break;
    case 'ai-target': S.aiForm.target = target.value; break;
    case 'ai-use-domains': S.aiForm.useDomains = target.checked; break;
    case 'ai-use-suffixes': S.aiForm.useSuffixes = target.checked; break;
    case 'ai-use-ipv4': S.aiForm.useIpv4 = target.checked; break;
    case 'ai-use-ipv6': S.aiForm.useIpv6 = target.checked; break;
    default: break;
  }
});
document.addEventListener('change', (e) => {
  const cb = e.target;
  if (!cb.classList?.contains('dp-group-check') && !cb.classList?.contains('dp-item-check')) return;
  const kind = cb.classList.contains('dp-group-check') ? 'group' : 'item';
  if (!handleDevicePickChange(kind, cb.dataset.id, cb.checked)) cb.checked = false;
});
document.addEventListener('change', (e) => {
  const target = e.target;
  if (target.id === 'dp-group-per-item' || target.id === 'dp-item-per-item') {
    const kind = target.id === 'dp-group-per-item' ? 'group' : 'item';
    if (kind === 'group') S.deviceGroupPerItem = target.checked;
    else S.deviceItemPerItem = target.checked;
    renderDeviceTargetRows(kind);
    return;
  }
  if (target.id === 'dp-group-target' || target.id === 'dp-item-target') {
    const kind = target.id === 'dp-group-target' ? 'group' : 'item';
    const perItem = kind === 'group' ? S.deviceGroupPerItem : S.deviceItemPerItem;
    if (perItem) return;
    const ids = kind === 'group' ? (S.deviceGroupPick || []) : (S.deviceItemPick || []);
    const mapKey = kind === 'group' ? 'deviceGroupTargets' : 'deviceItemTargets';
    if (!S[mapKey] || typeof S[mapKey] !== 'object') S[mapKey] = {};
    for (const id of ids) S[mapKey][id] = target.value;
    renderDeviceTargetRows(kind);
    return;
  }
  if (target.classList?.contains('dp-pick-target')) {
    const kind = target.dataset.kind === 'group' ? 'group' : 'item';
    const id = target.dataset.id || '';
    const mapKey = kind === 'group' ? 'deviceGroupTargets' : 'deviceItemTargets';
    if (!S[mapKey] || typeof S[mapKey] !== 'object') S[mapKey] = {};
    if (id) S[mapKey][id] = target.value;
  }
});
document.addEventListener('change', (e) => {
  const target = e.target;
  const picker = target.closest?.('.target-picker');
  if (!picker) return;
  if (!target.classList?.contains('target-picker-type') && !target.classList?.contains('target-picker-detail')) return;
  const hidden = picker.querySelector('.target-picker-value');
  const typeSelect = picker.querySelector('.target-picker-type');
  const detailSelect = picker.querySelector('.target-picker-detail');
  const note = picker.querySelector('.target-picker-note');
  if (!hidden || !typeSelect || !detailSelect) return;
  if (target.classList.contains('target-picker-type')) {
    const type = typeSelect.value;
    const currentType = targetTypeFromValue(hidden.value);
    if (targetTypeHasDetail(type)) {
      const preserve = currentType === type ? hidden.value : '';
      detailSelect.innerHTML = buildTargetDetailOptionsHtml(type, preserve);
      detailSelect.style.display = '';
      if (preserve) detailSelect.value = preserve;
      if (!detailSelect.value && detailSelect.options.length) detailSelect.selectedIndex = 0;
      hidden.value = detailSelect.value || '';
    } else {
      detailSelect.innerHTML = '';
      detailSelect.style.display = 'none';
      hidden.value = type;
    }
    if (note) note.textContent = targetTypeNote(type);
  } else {
    hidden.value = detailSelect.value || '';
    if (note) note.textContent = targetTypeNote(typeSelect.value);
  }
  hidden.dispatchEvent(new Event('change', { bubbles: true }));
});

document.addEventListener('input', (e) => {
  if (e.target.id !== 'bulk-search') return;
  S.bulkSearch = e.target.value;
  renderBulkList();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.target?.id !== 'access-search') return;
  if (!S.access) return;
  e.preventDefault();
  S.access.q = String(e.target.value || '').trim();
  loadDeviceAccess(0);
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'bulk-all') {
    const visible = bulkVisibleItems();
    const set = new Set(S.bulkSelected);
    for (const it of visible) {
      if (e.target.checked) set.add(it.id);
      else set.delete(it.id);
    }
    S.bulkSelected = [...set];
    $$('.bulk-item-check').forEach((cb) => { cb.checked = set.has(cb.dataset.id); });
    updateBulkState();
    return;
  }
  if (!e.target.classList?.contains('bulk-item-check')) return;
  const id = e.target.dataset.id;
  if (!id) return;
  const set = new Set(S.bulkSelected);
  if (e.target.checked) set.add(id);
  else set.delete(id);
  S.bulkSelected = [...set];
  updateBulkState();
});

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('#login-password').value;
  $('#login-error').textContent = '';
  try {
    const res = await api('/api/login', 'POST', { password: pw });
    if (res.token) setToken(res.token);
    showMain();
    document.querySelector('#view').innerHTML = '<div class="empty">正在加载…</div>';
    await loadCore();
    await openTab(S.tab);
  } catch (err) {
    $('#login-error').textContent = err.message || '登录失败';
  }
});

async function boot() {
  consumeSsoHash();
  try {
    const me = await api('/api/me');
    if (!me.authenticated) { showLogin(); return; }
    showMain();
    document.querySelector('#view').innerHTML = '<div class="empty">正在加载…</div>';
    await loadCore();
    await openTab('overview');
  } catch (e) {
    if (!e.unauthorized) showLogin();
  }
}
boot();
setInterval(discoveryAutoTick, DISCOVERY_AUTO_MS);
