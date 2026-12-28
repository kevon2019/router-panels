'use strict';

const $ = (id) => document.getElementById(id);
let current = null;
let loading = false;
let actionBusy = false;
let discoverData = null;
let cfData = null;
let toastTimer = null;
let istoreLastActions = [];

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function safeUrl(value) {
  try {
    const u = new URL(String(value));
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '#';
  } catch { return '#'; }
}

function fmt(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (isNaN(d.getTime())) return esc(value);
  return d.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function pill(text, cls) {
  return `<span class="pill ${cls || ''}">${esc(text)}</span>`;
}

function showToast(message, kind) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind || ''}`.trim();
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 6500);
}

async function api(path, options = {}) {
  const method = options.method || 'GET';
  const headers = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-Requested-With'] = 'v6-panel';
  const res = await fetch(path, {
    method,
    headers,
    cache: 'no-store',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function setBusy(btn, busy) {
  if (btn) btn.disabled = !!busy;
}

function mappingBadge(state) {
  const map = {
    ok: ['已同步', 'pill-ok'],
    disabled: ['已禁用', 'pill-muted'],
    pending: ['待同步', 'pill-muted'],
    'no-wan': ['无可用线路', 'pill-warn'],
    error: ['同步失败', 'pill-bad']
  };
  return map[state] || [state || '未同步', 'pill-muted'];
}

function wanStateBadge(state) {
  const map = {
    ok: ['已同步', 'pill-ok'],
    'no-ipv6': ['无 IPv6', 'pill-muted'],
    error: ['错误', 'pill-bad']
  };
  return map[state] || [state || '未知', 'pill-muted'];
}

function actionText(action) {
  return ({
    created: '已创建 AAAA', updated: '已更新 AAAA', replaced: '已替换 AAAA',
    deleted: '已删除 AAAA', noop: '未变化', error: '失败'
  })[action] || (action || '—');
}

function lineStateLabel(state) {
  return ({ up: '在线', down: '离线', unknown: '未知' })[state] || state || '未知';
}

function modeLabel(mode) {
  const map = {
    auto: '自动',
    all: '全部可用 WAN',
    inherit: '跟随全局',
    Wan10086: 'Wan10086（移动）',
    Wan10010: 'Wan10010（联通）',
    Wan5G: 'Wan5G（5G）'
  };
  return map[mode] || mode || '—';
}

function effectiveLabel(m) {
  if (!m) return '—';
  if (m.wanMode === 'inherit') {
    return `跟随全局（${modeLabel(m.effectiveMode)}）`;
  }
  return modeLabel(m.wanMode);
}

function renderAlerts(s) {
  const list = Array.isArray(s.warnings) ? s.warnings : [];
  $('alerts').innerHTML = list.map(w => `<div class="alert">${esc(w)}</div>`).join('');
}

function renderSummary(s) {
  const mappings = s.mappings || [];
  const enabled = mappings.filter(m => m.enabled);
  const ready = enabled.filter(m => m.state === 'ok');
  const policyOk = s.firewall.policies.wan.input === 'REJECT' &&
    s.firewall.policies.usb5g.input === 'REJECT';
  const certDays = s.cert && typeof s.cert.daysLeft === 'number' ? s.cert.daysLeft : null;
  const cards = [
    {
      label: '映射服务',
      value: `${enabled.length} 条`,
      detail: `${ready.length} 条 AAAA 已就绪`
    },
    {
      label: '全局入口线路',
      value: modeLabel(s.state.globalWanMode),
      detail: s.line.bestWan ? `自动最佳 ${s.line.bestWan}` : '无可用线路'
    },
    {
      label: 'AAAA 同步',
      value: `${ready.length}/${enabled.length || 0}`,
      detail: s.mappingDns.updated ? `更新 ${s.mappingDns.updated}` : '等待首次同步'
    },
    {
      label: 'WAN 入站',
      value: policyOk ? '已收口' : '未收口',
      detail: `WAN ${s.firewall.policies.wan.input || '?'} · 5G ${s.firewall.policies.usb5g.input || '?'}`
    },
    {
      label: 'Tailscale',
      value: s.tailscale.loggedIn ? '已连接' : '未登录',
      detail: s.tailscale.state || 'Unknown'
    },
    {
      label: 'TLS 证书',
      value: certDays == null ? '—' : `${certDays} 天`,
      detail: s.cert && s.cert.validTo ? `到期 ${s.cert.validTo}` : '未读取到证书'
    }
  ];
  $('summary').innerHTML = cards.map(c => `
    <div class="summary-card">
      <div class="label">${esc(c.label)}</div>
      <div class="value">${esc(c.value)}</div>
      <div class="detail">${esc(c.detail)}</div>
    </div>
  `).join('');
}

function renderEntries(s) {
  const mappings = (s.mappings || []).filter(m => m.enabled);
  const cfEntries = s.cfPublicEntries || [];
  if (!mappings.length && !cfEntries.length) {
    $('entries').innerHTML = '<div class="empty">暂无公网入口。</div>';
    return;
  }
  const mappingHtml = mappings.map(m => `
    <div class="entry">
      <div>
        <div class="entry-host">${esc(m.host)}</div>
        <div class="entry-url">${esc(m.url)}</div>
        ${(m.aliases || []).map(a => `
          <div class="entry-url"><a target="_blank" rel="noopener" href="${esc(safeUrl('https://' + a + '/'))}">https://${esc(a)}/</a> <span class="hint">CF 双栈备用</span></div>
        `).join('')}
        <div class="hint">${esc(m.selectedWans && m.selectedWans.length ? '入口: ' + m.selectedWans.join(', ') : '等待线路同步')}</div>
      </div>
      <a class="btn-link" target="_blank" rel="noopener" href="${esc(safeUrl(m.url))}">打开入口</a>
    </div>
  `).join('');
  const cfHtml = cfEntries.map(e => `
    <div class="entry">
      <div>
        <div class="entry-host">${esc(e.host)}</div>
        <div class="entry-url">${esc(e.url)}</div>
        <div class="hint">Cloudflare Tunnel · IPv4+IPv6</div>
      </div>
      <a class="btn-link" target="_blank" rel="noopener" href="${esc(safeUrl(e.url))}">打开入口</a>
    </div>
  `).join('');
  $('entries').innerHTML = mappingHtml + cfHtml;
}

function renderWans(s) {
  const wans = s.wildcard.wans || [];
  if (!wans.length) {
    $('wans').innerHTML = '<tr><td colspan="5" class="empty">等待 DDNS 状态。</td></tr>';
    return;
  }
  $('wans').innerHTML = wans.map(w => {
    const [text, cls] = wanStateBadge(w.state);
    return `
      <tr>
        <td><strong>${esc(w.name)}</strong></td>
        <td>${w.interface ? `<code>${esc(w.interface)}</code>` : '<span class="hint">—</span>'}</td>
        <td>${w.ipv6 ? `<code>${esc(w.ipv6)}</code>` : '<span class="hint">无公网 IPv6</span>'}</td>
        <td>${pill(text, cls)}</td>
        <td><span class="hint">${esc(actionText(w.action))}</span></td>
      </tr>`;
  }).join('');
}

function renderTailscale(s) {
  const ts = s.tailscale || {};
  const health = ts.health && ts.health.length ? `<div class="hint">${esc(ts.health.join('; '))}</div>` : '';
  if (ts.loggedIn) {
    $('tailscale').innerHTML = `
      <dl class="kv-grid">
        <dt>状态</dt><dd>${pill('已连接', 'pill-ok')}${health}</dd>
        <dt>设备名</dt><dd>${esc(ts.hostname || '—')}</dd>
        <dt>Tailscale IP</dt><dd>${(ts.ips || []).map(ip => `<code>${esc(ip)}</code>`).join(' ') || '—'}</dd>
        <dt>对端</dt><dd>${esc(ts.peersOnline)} / ${esc(ts.peers)} 在线</dd>
        <dt>子网路由</dt><dd><code>192.168.1.0/24</code> <span class="hint">需在管理台批准</span></dd>
        <dt>管理台</dt><dd><a target="_blank" rel="noopener" href="https://login.tailscale.com/admin/machines">打开 Tailscale 管理台</a></dd>
      </dl>`;
    return;
  }
  $('tailscale').innerHTML = `
    <dl class="kv-grid">
      <dt>状态</dt><dd>${pill(ts.state ? '未登录 (' + ts.state + ')' : '未登录', 'pill-warn')}${health}</dd>
      <dt>设备名</dt><dd>${esc(ts.hostname || '—')}</dd>
      <dt>下一步</dt><dd>运行 <code>tailscale up --advertise-routes=192.168.1.0/24 --accept-dns=false</code>，并在管理台批准子网路由。</dd>
    </dl>`;
}

function renderCert(s) {
  const c = s.cert || {};
  if (c.error) {
    $('cert').innerHTML = `<div class="empty">${esc(c.error)}</div>`;
    return;
  }
  $('cert').innerHTML = `
    <dl class="kv-grid">
      <dt>主题</dt><dd><code>${esc(c.subject || '—')}</code></dd>
      <dt>签发者</dt><dd>${esc(c.issuer || '—')}</dd>
      <dt>到期</dt><dd>${esc(c.validTo || '—')} <span class="hint">剩余 ${esc(c.daysLeft)} 天</span></dd>
      <dt>覆盖</dt><dd><code>*.v6.example.com</code>，<code>v6.example.com</code></dd>
    </dl>`;
}

function portChips(allowed, skipSystem = true) {
  const sys = new Set(['Allow-DHCP-Renew', 'Allow-DHCPv6']);
  const list = (allowed || []).filter(a => !skipSystem || !sys.has(a.name));
  return list.map(a => `<span class="port-chip"><strong>${esc(a.port)}/${esc(a.proto)}</strong><span class="port-name">${esc(a.name || '规则')}</span></span>`).join('');
}

function renderOverviewFirewall(s) {
  const html = portChips(s.firewall.allowed);
  $('overviewFirewall').innerHTML = html || '<span class="hint">没有放行的 TCP/UDP 端口</span>';
}

function renderApps(s) {
  const apps = s.apps || [];
  if (!apps.length) {
    $('apps').innerHTML = '<div class="empty">暂无应用。</div>';
    return;
  }
  $('apps').innerHTML = apps.map(a => {
    let status;
    if (a.installed === false) status = pill('未安装', 'pill-muted');
    else if (a.running === true) status = pill('运行中', 'pill-ok');
    else if (a.running === null) status = pill('已登记', 'pill-muted');
    else status = pill('未运行', 'pill-muted');
    const meta = [a.group, a.version ? `v${a.version}` : null, a.custom ? '自定义' : null].filter(Boolean).map(esc).join(' · ');
    const canOpen = a.installed !== false && a.url && a.running !== false;
    const actions = [];
    if (canOpen) actions.push(`<a class="btn-link" target="_blank" rel="noopener" href="${esc(safeUrl(a.url))}">打开</a>`);
    if (a.custom) actions.push(`<button class="btn btn-xs btn-danger" type="button" data-delete-app="${esc(a.id)}">删除</button>`);
    return `
      <article class="app-card">
        <div class="app-top"><div class="app-name">${esc(a.name)}</div>${status}</div>
        <div class="app-desc">${esc(a.desc || '')}</div>
        <div class="app-meta">${meta}</div>
        ${actions.length ? `<div class="app-actions">${actions.join('')}</div>` : ''}
      </article>`;
  }).join('');
}

function renderDiscovery() {
  const rows = (discoverData && discoverData.listening) || [];
  if (!rows.length) {
    $('discover').innerHTML = `<tr><td colspan="4" class="empty">${discoverData ? '没有发现监听中的 TCP 服务。' : '尚未扫描；点击“重新扫描”获取本机监听服务。'}</td></tr>`;
    return;
  }
  $('discover').innerHTML = rows.map(svc => {
    const binds = svc.binds || [];
    const shown = binds.slice(0, 2).join(', ') + (binds.length > 2 ? ` +${binds.length - 2}` : '');
    const proc = String(svc.process || '').split('/').pop() || svc.process || '—';
    return `
      <tr>
        <td><strong>${esc(svc.port)}</strong></td>
        <td>${esc(shown || '—')}</td>
        <td>${esc(proc)}</td>
        <td class="right">
          <button class="btn btn-xs btn-ghost" type="button" data-fill-port="${esc(svc.port)}">填入表单</button>
          <button class="btn btn-xs" type="button" data-add-port="${esc(svc.port)}">一键添加</button>
        </td>
      </tr>`;
  }).join('');
}

function renderCf() {
  const table = $('cfTable');
  if (!cfData) {
    table.innerHTML = '<tr><td colspan="3" class="empty">尚未读取 Cloudflare Tunnel 映射。</td></tr>';
    $('cfSyncInfo').textContent = '读取 Cloudflare 活动隧道里的公网入口 → 内部服务映射。';
    return;
  }
  if (cfData.ok === false) {
    table.innerHTML = `<tr><td colspan="3" class="empty">读取失败：${esc(cfData.error || '未知错误')}</td></tr>`;
    $('cfSyncInfo').textContent = 'Cloudflare Tunnel 映射读取失败';
    return;
  }
  const entries = cfData.entries || [];
  const imported = (current && current.apps) || [];
  const importedCount = imported.filter(a => a.source === 'cf-tunnel').length;
  const source = cfData.source === 'cloudflare-api' ? 'Cloudflare API' :
    (cfData.source === 'local-backup' ? '本地备份' : cfData.source || '未知来源');
  const last = current && current.state && current.state.cfSync;
  $('cfSyncInfo').textContent =
    `来源：${source} · 隧道 ${cfData.tunnel || '—'} · 当前 ${entries.length} 条；面板已导入 ${importedCount} 条` +
    (last && last.at ? ` · 上次同步 ${last.at}` : '') +
    (cfData.apiError ? `（API 失败，已用备份：${cfData.apiError}）` : '');
  if (!entries.length) {
    table.innerHTML = '<tr><td colspan="3" class="empty">当前活动隧道没有可同步的映射。</td></tr>';
    return;
  }
  table.innerHTML = entries.map(e => {
    const exists = imported.some(a =>
      a.source === 'cf-tunnel' && a.cfHostname === e.hostname && a.cfService === e.service &&
      (a.cfPath || '') === (e.path || '')
    );
    const publicUrl = `https://${e.hostname}${e.path || '/'}`;
    return `
      <tr>
        <td><a target="_blank" rel="noopener" href="${esc(safeUrl(publicUrl))}">${esc(e.hostname)}${esc(e.path || '')}</a></td>
        <td><code>${esc(e.service)}</code></td>
        <td>${exists ? pill('已导入', 'pill-ok') : pill('未导入', 'pill-muted')}</td>
      </tr>`;
  }).join('');
}

function syncMappingFormOptions(s) {
  const select = $('mappingApp');
  const prev = select.value;
  const apps = (s.apps || []).filter(a => a.internalUrl);
  select.innerHTML = '<option value="">— 手动填写 —</option>' + apps.map(a =>
    `<option value="${esc(a.id)}">${esc(a.name)}</option>`
  ).join('');
  if (apps.some(a => a.id === prev)) select.value = prev;
}

function renderMappings(s) {
  const mappings = s.mappings || [];
  if (!mappings.length) {
    $('mappings').innerHTML = '<tr><td colspan="6" class="empty">还没有映射。</td></tr>';
    return;
  }
  $('mappings').innerHTML = mappings.map(m => {
    const [stText, stCls] = mappingBadge(m.state);
    const entry = m.selectedWans && m.selectedWans.length ? m.selectedWans.join(', ') : '—';
    return `
      <tr>
        <td>
          <strong>${esc(m.name || m.host)}</strong>
          <div class="hint"><a target="_blank" rel="noopener" href="${esc(safeUrl(m.url))}">${esc(m.host)}</a></div>
          ${(m.aliases || []).map(a => `<div class="hint"><a target="_blank" rel="noopener" href="${esc(safeUrl('https://' + a + '/'))}">${esc(a)}</a> · CF 双栈备用</div>`).join('')}
        </td>
        <td><code>${esc(m.backend)}</code></td>
        <td>${esc(effectiveLabel(m))}</td>
        <td>${esc(entry)}</td>
        <td>${pill(stText, stCls)}${m.action ? `<div class="hint">${esc(actionText(m.action))}</div>` : ''}</td>
        <td class="right">
          <button class="btn btn-xs btn-ghost" type="button" data-edit-mapping="${esc(m.id)}">编辑</button>
          <button class="btn btn-xs btn-danger" type="button" data-delete-mapping="${esc(m.id)}">删除</button>
        </td>
      </tr>`;
  }).join('');
}

function renderLines(s) {
  const lines = s.line.lines || [];
  const wans = s.line.wans || [];
  $('bestWan').textContent = s.line.bestWan ? `自动当前最佳：${s.line.bestWan}` : '当前没有可用线路';
  if (!lines.length) {
    $('lines').innerHTML = '<tr><td colspan="6" class="empty">没有线路评分数据。</td></tr>';
    return;
  }
  $('lines').innerHTML = lines.map(l => {
    const w = wans.find(x => x.name === l.name) || {};
    return `
      <tr>
        <td><strong>${esc(l.name)}</strong></td>
        <td>${pill(lineStateLabel(l.state), l.state === 'up' ? 'pill-ok' : 'pill-warn')}</td>
        <td>${esc(l.weight)}</td>
        <td>${l.domRttMs ? esc(l.domRttMs) + ' ms' : '—'}</td>
        <td>${esc(l.lossPct)}%</td>
        <td>${w.ipv6 ? `<code>${esc(w.ipv6)}</code>` : '<span class="hint">无</span>'}</td>
      </tr>`;
  }).join('');
}

function renderFirewallOptions(s) {
  const select = $('fwAppSelect');
  const prev = select.value;
  const apps = (s.apps || []).filter(a => a.ports && a.ports.length);
  select.innerHTML = apps.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  if (apps.some(a => a.id === prev)) select.value = prev;
  const chosen = apps.find(a => a.id === select.value) || apps[0];
  const portSel = $('fwAppPort');
  const prevPort = portSel.value;
  const ports = (chosen && chosen.ports) || [];
  portSel.innerHTML = ports.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  if (ports.map(String).includes(prevPort)) portSel.value = prevPort;
}

function renderFirewall(s) {
  const fw = s.firewall;
  const policies = fw.policies || {};
  const policyChip = zone => {
    const p = policies[zone] || {};
    const ok = p.input === 'REJECT' && p.forward === 'REJECT';
    return pill(`${zone}: ${p.input || '?'} / ${p.forward || '?'}`, ok ? 'pill-ok' : 'pill-warn');
  };
  $('firewallPolicies').innerHTML = `${policyChip('wan')}${policyChip('usb5g')}`;
  const rules = fw.rules || [];
  if (!rules.length) {
    $('firewallRules').innerHTML = '<tr><td colspan="6" class="empty">没有匹配的 WAN 端口规则。</td></tr>';
    return;
  }
  $('firewallRules').innerHTML = rules.map(r => {
    const toggle = r.locked ? pill('核心', 'pill-muted') :
      `<button class="btn btn-xs ${r.enabled ? 'btn-ghost' : ''}" type="button" data-toggle-rule="${esc(r.section)}" data-enabled="${r.enabled ? '1' : '0'}">${r.enabled ? '停用' : '启用'}</button>`;
    const del = r.managed ? `<button class="btn btn-xs btn-danger" type="button" data-delete-rule="${esc(r.section)}">删除</button>` : '';
    return `
      <tr>
        <td><strong>${esc(r.name)}</strong><div class="hint">${r.target === 'REJECT' ? '拒绝' : '放行'} · ${esc(r.family)}</div></td>
        <td>${esc(r.src)}</td>
        <td><code>${esc(r.proto)} ${esc(r.port)}</code></td>
        <td>${r.source ? `<code>${esc(r.source)}</code>` : '<span class="hint">所有</span>'}</td>
        <td>${pill(r.enabled ? '启用' : '禁用', r.enabled ? 'pill-ok' : 'pill-muted')}</td>
        <td class="right">${toggle} ${del}</td>
      </tr>`;
  }).join('');
}

function renderBackups(s) {
  const backups = s.backups || [];
  if (!backups.length) {
    $('backups').innerHTML = '<tr><td colspan="4" class="empty">还没有备份。</td></tr>';
    return;
  }
  $('backups').innerHTML = backups.map(b => `
    <tr>
      <td><code>${esc(b.name)}</code></td>
      <td>${fmt(b.mtime)}</td>
      <td>${fmtBytes(b.size)}</td>
      <td class="right">
        ${b.restorable ? `<button class="btn btn-xs" type="button" data-restore-backup="${esc(b.name)}">恢复</button>` : '<span class="hint">不可恢复</span>'}
        <button class="btn btn-xs btn-danger" type="button" data-delete-backup="${esc(b.name)}">删除</button>
      </td>
    </tr>`).join('');
}

function renderIstoreBackups(backups) {
  const list = backups || [];
  if (!list.length) {
    $('istoreBackups').innerHTML = '<tr><td colspan="4" class="empty">还没有 iStore 备份。</td></tr>';
    return;
  }
  $('istoreBackups').innerHTML = list.map(b => `
    <tr>
      <td><code>${esc(b.name)}</code></td>
      <td>${fmt(b.mtime)}</td>
      <td>${fmtBytes(b.size)}</td>
      <td class="right">
        ${b.restorable ? `<button class="btn btn-xs" type="button" data-restore-istore-backup="${esc(b.name)}">恢复</button>` : '<span class="hint">不可恢复</span>'}
        <button class="btn btn-xs btn-danger" type="button" data-delete-istore-backup="${esc(b.name)}">删除</button>
      </td>
    </tr>`).join('');
}

function renderIstore(s) {
  const st = (s && s.istore) || null;
  if (!st) {
    $('istoreSummary').innerHTML = '';
    $('istoreDiag').innerHTML = '<div class="empty">iStore 状态不可用。</div>';
    renderIstoreBackups([]);
    return;
  }
  const stat = st.static || {};
  const http = st.http || {};
  const backups = st.backups || [];
  const cards = [
    { label: 'iStore 应用', value: `${st.appCount || 0} 个`, detail: `应用清单 ${st.appListEntries || 0} 条` },
    { label: '静态检测', value: `${stat.failed || 0} 失败`, detail: `${stat.total || 0} 项 · ${stat.time || '尚未执行'}` },
    { label: '页面检测', value: `${http.failed || 0} 失败`, detail: `${http.total || 0} 项 · 文件管理 ${http.filemanager || '未检查'}` },
    { label: 'iStore 备份', value: `${backups.length} 个`, detail: backups[0] ? `最近 ${backups[0].name}` : '还没有备份' }
  ];
  $('istoreSummary').innerHTML = cards.map(c => `
    <div class="summary-card">
      <div class="label">${esc(c.label)}</div>
      <div class="value">${esc(c.value)}</div>
      <div class="detail">${esc(c.detail)}</div>
    </div>
  `).join('');

  const rows = [];
  rows.push({
    id: 'STATIC',
    label: '静态检测',
    detail: `${stat.time || '尚未执行'} · ${stat.total || 0} 项 · 失败 ${stat.failed || 0} · 无入口 ${stat.noEntryOrExternal || 0}`,
    ok: (stat.failed || 0) === 0
  });
  if (http.time) {
    rows.push({
      id: 'HTTP',
      label: '页面检测',
      detail: `${http.time} · ${http.total || 0} 项 · 失败 ${http.failed || 0} · 文件管理 ${http.filemanager || '未检查'}`,
      ok: (http.failed || 0) === 0 && http.filemanager !== 'FAIL'
    });
  } else {
    rows.push({ id: 'HTTP', label: '页面检测', detail: '尚未执行（需要 LuCI 登录态或点击“页面深度检测”）', ok: true });
  }
  if (http.filemanager) {
    rows.push({
      id: 'FILE',
      label: 'Linkease 文件管理',
      detail: http.filemanager === 'FAIL' ? (http.filemanagerDetail || '检查失败') : http.filemanager,
      ok: http.filemanager !== 'FAIL'
    });
  }
  for (const f of (stat.failures || [])) rows.push({ id: 'FAIL', label: f, detail: '静态检测失败', ok: false });
  for (const f of (http.failures || [])) rows.push({ id: 'FAIL', label: f, detail: '页面检测失败', ok: false });
  for (const a of istoreLastActions) rows.push({ id: 'FIX', label: '修复动作', detail: a, ok: true });
  renderDiagRows(rows, $('istoreDiag'));
  renderIstoreBackups(backups);
}

function renderDiagRows(rows, target) {
  if (!rows || !rows.length) {
    target.innerHTML = '';
    return;
  }
  target.innerHTML = rows.map(r => `
    <div class="diag-row ${r.ok ? 'ok' : 'bad'}">
      <span class="diag-id">${esc(r.id || '')}</span>
      <span class="diag-label">${esc(r.label || '')}</span>
      <span class="diag-detail">${esc(r.detail || '')}</span>
    </div>`).join('');
}

function renderStatus(s) {
  current = s;
  $('ddnsRecord').textContent = s.wildcard.record || '*.v6.example.com';
  renderAlerts(s);
  renderSummary(s);
  renderEntries(s);
  renderWans(s);
  renderTailscale(s);
  renderCert(s);
  renderOverviewFirewall(s);
  renderApps(s);
  renderDiscovery();
  renderCf();
  syncMappingFormOptions(s);
  renderMappings(s);
  renderLines(s);
  renderFirewallOptions(s);
  renderFirewall(s);
  renderBackups(s);
  renderIstore(s);
  if (document.activeElement !== $('wanPolicyMode')) {
    $('wanPolicyMode').value = s.state.globalWanMode;
  }
}

async function load() {
  if (loading) return;
  loading = true;
  const btn = $('refreshBtn');
  if (btn) btn.disabled = true;
  try {
    const s = await api('/api/status');
    renderStatus(s);
  } catch (e) {
    $('alerts').innerHTML = `<div class="alert">读取状态失败：${esc(e.message || e)}</div>`;
  } finally {
    loading = false;
    if (btn) btn.disabled = false;
  }
}

async function loadDiscover() {
  try {
    discoverData = await api('/api/discover');
    renderDiscovery();
  } catch (e) {
    showToast(`扫描失败：${e.message || e}`, 'bad');
  }
}

async function loadCf() {
  try {
    cfData = await api('/api/cf/ingress');
  } catch (e) {
    cfData = { ok: false, error: e.message || String(e) };
  }
  renderCf();
}

function activateTab(name) {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'services' && !discoverData) loadDiscover();
  if (name === 'services' && !cfData) loadCf();
}

function resetMappingForm() {
  $('mappingId').value = '';
  $('mappingName').value = '';
  $('mappingLabel').value = '';
  $('mappingBackend').value = '';
  $('mappingWanMode').value = 'inherit';
  $('mappingEnabled').checked = true;
  $('mappingFormTitle').textContent = '添加外网映射';
}

function editMapping(id) {
  if (!current) return;
  const m = (current.mappings || []).find(x => x.id === id);
  if (!m) return;
  $('mappingId').value = m.id;
  $('mappingName').value = m.name || '';
  const domain = current.state.domain;
  $('mappingLabel').value = m.host === domain ? '' : m.host.replace(new RegExp('\\.?' + domain.replace(/\./g, '\\.') + '$'), '');
  $('mappingBackend').value = m.backend;
  $('mappingWanMode').value = m.wanMode;
  $('mappingEnabled').checked = m.enabled !== false;
  $('mappingFormTitle').textContent = '编辑外网映射';
  activateTab('mappings');
  $('mappingForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function discoveredUrl(svc) {
  const binds = svc.binds || [];
  const loopbackOnly = binds.length && binds.every(b => b === '127.0.0.1' || b === '::1');
  const host = loopbackOnly ? '127.0.0.1' : '192.168.1.254';
  return `http://${host}:${svc.port}/`;
}

function fillDiscovered(port) {
  if (!discoverData) return;
  const svc = (discoverData.listening || []).find(x => String(x.port) === String(port));
  if (!svc) return;
  const proc = String(svc.process || '').split('/').pop() || '服务';
  $('appName').value = `${proc} (${svc.port})`;
  $('appGroup').value = '发现的服务';
  $('appUrl').value = discoveredUrl(svc);
  $('appDesc').value = `监听端口 ${svc.port} · ${(svc.binds || []).slice(0, 3).join(', ')}`;
  $('appPorts').value = String(svc.port);
  $('appName').focus();
}

async function addDiscovered(port, btn) {
  if (!discoverData) return;
  const svc = (discoverData.listening || []).find(x => String(x.port) === String(port));
  if (!svc) return;
  const proc = String(svc.process || '').split('/').pop() || '服务';
  setBusy(btn, true);
  try {
    await api('/api/apps', {
      method: 'POST',
      body: {
        name: `${proc} (${svc.port})`,
        group: '发现的服务',
        desc: `监听端口 ${svc.port} · ${(svc.binds || []).slice(0, 3).join(', ')}`,
        url: discoveredUrl(svc),
        internalUrl: discoveredUrl(svc),
        ports: [svc.port]
      }
    });
    showToast('已添加自定义应用', 'ok');
    await load();
  } catch (e) {
    showToast(`添加失败：${e.message || e}`, 'bad');
  } finally {
    setBusy(btn, false);
  }
}

async function runButton(btn, fn, successText) {
  if (actionBusy) return;
  actionBusy = true;
  setBusy(btn, true);
  try {
    await fn();
    if (successText) showToast(successText, 'ok');
    await load();
  } catch (e) {
    showToast(`操作失败：${e.message || e}`, 'bad');
  } finally {
    actionBusy = false;
    setBusy(btn, false);
  }
}

async function submitForm(ev, form, fn) {
  ev.preventDefault();
  const btn = form.querySelector('button[type="submit"]');
  if (actionBusy) return;
  actionBusy = true;
  setBusy(btn, true);
  try {
    await fn();
    await load();
  } catch (e) {
    showToast(`操作失败：${e.message || e}`, 'bad');
  } finally {
    actionBusy = false;
    setBusy(btn, false);
  }
}

$('tabs').addEventListener('click', ev => {
  const btn = ev.target.closest('.tab');
  if (btn) activateTab(btn.dataset.tab);
});

$('refreshBtn').addEventListener('click', load);

$('appForm').addEventListener('submit', ev => submitForm(ev, $('appForm'), async () => {
  await api('/api/apps', {
    method: 'POST',
    body: {
      name: $('appName').value.trim(),
      group: $('appGroup').value.trim(),
      url: $('appUrl').value.trim(),
      internalUrl: $('appUrl').value.trim(),
      desc: $('appDesc').value.trim(),
      ports: $('appPorts').value.trim()
    }
  });
  $('appForm').reset();
  showToast('应用已添加', 'ok');
}));

$('apps').addEventListener('click', async ev => {
  const btn = ev.target.closest('[data-delete-app]');
  if (!btn) return;
  if (!confirm('确认删除这个自定义应用？')) return;
  setBusy(btn, true);
  try {
    await api(`/api/apps/${encodeURIComponent(btn.dataset.deleteApp)}`, { method: 'DELETE' });
    showToast('应用已删除', 'ok');
    await load();
  } catch (e) {
    showToast(`删除失败：${e.message || e}`, 'bad');
    setBusy(btn, false);
  }
});

$('discoverBtn').addEventListener('click', loadDiscover);
$('discover').addEventListener('click', ev => {
  const fill = ev.target.closest('[data-fill-port]');
  if (fill) { fillDiscovered(fill.dataset.fillPort); return; }
  const add = ev.target.closest('[data-add-port]');
  if (add) addDiscovered(add.dataset.addPort, add);
});

$('cfSyncBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  const r = await api('/api/cf/sync', { method: 'POST' });
  await loadCf();
  const source = r.source === 'cloudflare-api' ? 'Cloudflare API' : '本地备份';
  showToast(
    `已同步 ${r.imported} 条 CF Tunnel 映射（${r.tunnel}，${source}${r.apiError ? '，API 读取失败' : ''}）`,
    r.apiError ? 'bad' : 'ok'
  );
}, null));

$('mappingApp').addEventListener('change', ev => {
  if (!current) return;
  const app = (current.apps || []).find(a => a.id === ev.target.value);
  if (!app) return;
  if (app.internalUrl) {
    $('mappingBackend').value = app.internalUrl;
    if (!$('mappingName').value) $('mappingName').value = app.name;
  }
});

$('mappingForm').addEventListener('submit', ev => submitForm(ev, $('mappingForm'), async () => {
  const labelRaw = $('mappingLabel').value.trim().replace(/^\.+|\.+$/g, '');
  const domain = current.state.domain;
  if (!labelRaw) throw new Error('请填写子域名');
  const host = labelRaw.endsWith(domain) ? labelRaw : `${labelRaw}.${domain}`;
  const id = $('mappingId').value;
  const body = {
    name: $('mappingName').value.trim(),
    host,
    backend: $('mappingBackend').value.trim(),
    wanMode: $('mappingWanMode').value,
    enabled: $('mappingEnabled').checked
  };
  if (id) body.id = id;
  await api('/api/mappings', { method: 'POST', body });
  resetMappingForm();
  showToast(id ? '映射已更新' : '映射已添加', 'ok');
}));

$('mappingCancel').addEventListener('click', resetMappingForm);
$('mappings').addEventListener('click', async ev => {
  const edit = ev.target.closest('[data-edit-mapping]');
  if (edit) { editMapping(edit.dataset.editMapping); return; }
  const del = ev.target.closest('[data-delete-mapping]');
  if (!del) return;
  const m = (current.mappings || []).find(x => x.id === del.dataset.deleteMapping);
  if (!confirm(`确认删除映射 ${m ? m.host : ''}？对应的 AAAA 也会被清理。`)) return;
  setBusy(del, true);
  try {
    await api(`/api/mappings/${encodeURIComponent(del.dataset.deleteMapping)}`, { method: 'DELETE' });
    showToast('映射已删除', 'ok');
    await load();
  } catch (e) {
    showToast(`删除失败：${e.message || e}`, 'bad');
    setBusy(del, false);
  }
});

$('wanPolicyForm').addEventListener('submit', ev => submitForm(ev, $('wanPolicyForm'), async () => {
  await api('/api/wan/policy', { method: 'POST', body: { globalWanMode: $('wanPolicyMode').value } });
  showToast('全局入口线路已更新', 'ok');
}));

$('refreshLinesBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  await api('/api/actions/refresh-lines', { method: 'POST' });
  showToast('线路评分已刷新', 'ok');
}));

$('fwAppSelect').addEventListener('change', () => {
  if (!current) return;
  const app = (current.apps || []).find(a => a.id === $('fwAppSelect').value);
  const portSel = $('fwAppPort');
  portSel.innerHTML = ((app && app.ports) || []).map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
});

$('fwForm').addEventListener('submit', ev => submitForm(ev, $('fwForm'), async () => {
  await api('/api/firewall/rules', {
    method: 'POST',
    body: {
      name: $('fwName').value.trim(),
      zone: $('fwZone').value,
      proto: $('fwProto').value,
      port: $('fwPort').value.trim(),
      family: $('fwFamily').value,
      source: $('fwSource').value.trim(),
      enabled: true
    }
  });
  $('fwForm').reset();
  showToast('放行规则已添加', 'ok');
}));

$('fwAppForm').addEventListener('submit', ev => submitForm(ev, $('fwAppForm'), async () => {
  await api('/api/firewall/from-app', {
    method: 'POST',
    body: {
      appId: $('fwAppSelect').value,
      port: Number($('fwAppPort').value),
      zone: $('fwAppZone').value,
      proto: $('fwAppProto').value
    }
  });
  showToast('应用端口已加入放行规则', 'ok');
}));

$('firewallRules').addEventListener('click', async ev => {
  const toggle = ev.target.closest('[data-toggle-rule]');
  if (toggle) {
    const on = toggle.dataset.enabled !== '1';
    setBusy(toggle, true);
    try {
      await api('/api/firewall/toggle', { method: 'POST', body: { section: toggle.dataset.toggleRule, enabled: on } });
      showToast(on ? '规则已启用' : '规则已停用', 'ok');
      await load();
    } catch (e) { showToast(`操作失败：${e.message || e}`, 'bad'); setBusy(toggle, false); }
    return;
  }
  const del = ev.target.closest('[data-delete-rule]');
  if (!del) return;
  if (!confirm('确认删除这条面板创建的防火墙规则？')) return;
  setBusy(del, true);
  try {
    await api(`/api/firewall/rules/${encodeURIComponent(del.dataset.deleteRule)}`, { method: 'DELETE' });
    showToast('规则已删除', 'ok');
    await load();
  } catch (e) { showToast(`删除失败：${e.message || e}`, 'bad'); setBusy(del, false); }
});

$('backupBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  const r = await api('/api/backups', { method: 'POST', body: {} });
  showToast(`备份已创建：${r.name}`, 'ok');
}));

$('backups').addEventListener('click', async ev => {
  const del = ev.target.closest('[data-delete-backup]');
  if (del) {
    const name = del.dataset.deleteBackup;
    if (!confirm(`确认删除备份：${name}？此操作不可撤销。`)) return;
    setBusy(del, true);
    try {
      await api('/api/backups/delete', { method: 'POST', body: { name } });
      showToast('备份已删除', 'ok');
      await load();
    } catch (e) {
      showToast(`删除失败：${e.message || e}`, 'bad');
      setBusy(del, false);
    }
    return;
  }
  const btn = ev.target.closest('[data-restore-backup]');
  if (!btn) return;
  const name = btn.dataset.restoreBackup;
  if (!confirm(`确认从备份恢复：${name}？这会覆盖当前面板配置/防火墙/Tailscale 配置并重载服务。`)) return;
  setBusy(btn, true);
  try {
    const r = await api('/api/backups/restore', { method: 'POST', body: { name } });
    showToast(`已恢复：${r.backup}`, 'ok');
    await load();
  } catch (e) {
    showToast(`恢复失败：${e.message || e}`, 'bad');
    setBusy(btn, false);
  }
});

$('checkBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  const r = await api('/api/diagnostics/check', { method: 'POST' });
  renderDiagRows(r.checks, $('diagResults'));
  $('diagActions').innerHTML = '';
  showToast(r.ok ? '检测全部通过' : '检测发现问题', r.ok ? 'ok' : 'bad');
}, null));

$('repairBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  const r = await api('/api/diagnostics/repair', { method: 'POST' });
  renderDiagRows(r.actions, $('diagActions'));
  renderDiagRows(r.checks, $('diagResults'));
  showToast(r.ok ? '修复完成，检测通过' : '修复完成，但仍有问题', r.ok ? 'ok' : 'bad');
}, null));

$('syncBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  const r = await api('/api/actions/sync-dns', { method: 'POST' });
  if (r.error) throw new Error(r.error);
  showToast('全部 AAAA 已同步', 'ok');
}, null));

$('reloadProxyBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  await api('/api/actions/reload-proxy', { method: 'POST' });
  showToast('反向代理已重载', 'ok');
}, null));

$('istoreCheckBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  istoreLastActions = [];
  const r = await api('/api/istore/check', { method: 'POST' });
  showToast(r.message || (r.ok ? '静态检测通过' : '静态检测发现问题'), r.ok ? 'ok' : 'bad');
}, null));

$('istoreVerifyBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  istoreLastActions = [];
  const r = await api('/api/istore/verify', { method: 'POST' });
  showToast(r.message || '页面深度检测完成', r.ok === false ? 'bad' : 'ok');
}, null));

$('istoreRepairBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  istoreLastActions = [];
  const r = await api('/api/istore/repair', { method: 'POST' });
  istoreLastActions = r.actions || [];
  showToast(r.message || '修复完成', r.ok ? 'ok' : 'bad');
}, null));

$('istoreBackupBtn').addEventListener('click', ev => runButton(ev.currentTarget, async () => {
  const r = await api('/api/istore/backups', { method: 'POST', body: {} });
  showToast(`iStore 备份已创建：${r.name}`, 'ok');
}, null));

$('istoreBackups').addEventListener('click', async ev => {
  const del = ev.target.closest('[data-delete-istore-backup]');
  if (del) {
    const name = del.dataset.deleteIstoreBackup;
    if (!confirm(`确认删除 iStore 备份：${name}？此操作不可撤销。`)) return;
    setBusy(del, true);
    try {
      await api('/api/istore/backups/delete', { method: 'POST', body: { name } });
      showToast('iStore 备份已删除', 'ok');
      await load();
    } catch (e) {
      showToast(`删除失败：${e.message || e}`, 'bad');
      setBusy(del, false);
    }
    return;
  }
  const btn = ev.target.closest('[data-restore-istore-backup]');
  if (!btn) return;
  const name = btn.dataset.restoreIstoreBackup;
  if (!confirm(`确认从 iStore 备份恢复：${name}？这会覆盖 iStore 配置/应用配置/元数据，并清理 LuCI/iStore 缓存；恢复前会自动再备份当前配置。`)) return;
  setBusy(btn, true);
  try {
    const r = await api('/api/istore/backups/restore', { method: 'POST', body: { name } });
    showToast(`iStore 已恢复：${r.backup}`, 'ok');
    await load();
  } catch (e) {
    showToast(`恢复失败：${e.message || e}`, 'bad');
    setBusy(btn, false);
  }
});

setInterval(() => {
  if (document.hidden || loading || actionBusy) return;
  if (document.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
  load();
}, 60000);

load();
