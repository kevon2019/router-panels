'use strict';

const net = require('net');
const { run } = require('./common');

const CORE_SECTIONS = new Set(['v6proxy_wan', 'v6proxy_usb5g', 'tailscale_wan', 'tailscale_usb5g']);
const SYSTEM_NAME_RE = /^(Allow-|Support-)/;

function parseUciShow() {
  const r = run('uci', ['-q', 'show', 'firewall'], 10000);
  if (!r.ok) return null;
  const sections = new Map();
  for (const line of r.out.split('\n')) {
    let m = line.match(/^firewall\.([^.=]+)=(.*)$/);
    if (m) {
      sections.set(m[1], { id: m[1], type: unquote(m[2]), options: {} });
      continue;
    }
    m = line.match(/^firewall\.([^.=]+)\.([^.=]+)=(.*)$/);
    if (m) {
      const sec = sections.get(m[1]);
      if (sec) sec.options[m[2]] = unquote(m[3]);
    }
  }
  return sections;
}

function unquote(value) {
  let s = String(value || '');
  if (s.startsWith("'") && s.endsWith("'")) s = s.slice(1, -1);
  s = s.replace(/\\'/g, "'");
  return s;
}

function getPolicies() {
  const get = key => {
    const r = run('uci', ['-q', 'get', `firewall.${key}`], 4000);
    return r.ok ? r.out : '';
  };
  return {
    wan: { input: get('@zone[1].input'), forward: get('@zone[1].forward') },
    usb5g: { input: get('usb5g.input'), forward: get('usb5g.forward') },
    defaults: { input: get('@defaults[0].input'), forward: get('@defaults[0].forward') }
  };
}

function getRules() {
  const sections = parseUciShow();
  if (!sections) return [];
  const rules = [];
  for (const sec of sections.values()) {
    if (sec.type !== 'rule') continue;
    const o = sec.options;
    const src = o.src || '';
    if (!src.split(/\s+/).some(z => z === 'wan' || z === 'usb5g')) continue;
    const proto = o.proto || '';
    if (!/(^|\s)(tcp|udp)(\s|$)/.test(proto)) continue;
    if (!o.dest_port) continue;
    const target = o.target || '';
    if (target !== 'ACCEPT' && target !== 'REJECT') continue;
    const name = o.name || sec.id;
    if (SYSTEM_NAME_RE.test(name)) continue;
    const managed = sec.id.startsWith('v6panel_');
    rules.push({
      section: sec.id,
      name,
      src,
      proto,
      port: o.dest_port,
      target,
      family: o.family || 'any',
      source: o.src_ip || '',
      enabled: o.enabled !== '0',
      managed,
      locked: CORE_SECTIONS.has(sec.id) || false,
      created: o.v6panel_created || null
    });
  }
  rules.sort((a, b) => {
    if (a.managed !== b.managed) return a.managed ? -1 : 1;
    return String(a.port).localeCompare(String(b.port), undefined, { numeric: true });
  });
  return rules;
}

function allowedPorts() {
  const rows = [];
  for (const chain of ['zone_wan_input', 'zone_usb5g_input']) {
    const r = run('ip6tables', ['-S', chain], 5000);
    if (!r.ok) continue;
    for (const line of r.out.split('\n')) {
      if (!line.includes('-j ACCEPT') || !line.includes('--dport')) continue;
      const protoM = line.match(/-p\s+(\S+)/);
      const portM = line.match(/--dport\s+(\S+)/);
      if (!protoM || !portM) continue;
      if (!['tcp', 'udp'].includes(protoM[1])) continue;
      const commentM = line.match(/--comment\s+"!fw3:\s+([^"]+)"/);
      rows.push({ proto: protoM[1], port: portM[1], name: commentM ? commentM[1] : '' });
    }
  }
  const seen = new Map();
  for (const row of rows) {
    const key = `${row.proto}/${row.port}`;
    if (!seen.has(key)) seen.set(key, row);
  }
  return [...seen.values()].sort((a, b) => parseInt(a.port, 10) - parseInt(b.port, 10));
}

function getFirewallInfo() {
  return {
    policies: getPolicies(),
    rules: getRules(),
    allowed: allowedPorts()
  };
}

function normalizePortRange(port) {
  const v = String(port || '').trim();
  if (!/^\d{1,5}(-\d{1,5})?$/.test(v)) return null;
  const [a, b] = v.split('-').map(Number);
  if (a < 1 || a > 65535) return null;
  if (b != null && (b < 1 || b > 65535 || b < a)) return null;
  return v;
}

function validCidr(value) {
  if (!value) return true;
  const parts = String(value).trim().split('/');
  if (parts.length > 2) return false;
  const addr = parts[0];
  const isV4 = net.isIPv4(addr);
  const isV6 = net.isIPv6(addr);
  if (!isV4 && !isV6) return false;
  if (parts.length === 2) {
    const prefix = Number(parts[1]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (isV4 ? 32 : 128)) return false;
  }
  return true;
}

function normalizeNewRule(input) {
  const name = String(input.name || '').trim();
  if (!name || name.length > 80) throw new Error('规则名称不能为空且不能超过 80 字符');
  const zone = String(input.zone || 'wan');
  if (!['wan', 'usb5g'].includes(zone)) throw new Error('zone 只能是 wan 或 usb5g');
  const proto = String(input.proto || 'tcp');
  if (!['tcp', 'udp'].includes(proto)) throw new Error('协议只能是 tcp 或 udp');
  const port = normalizePortRange(input.port);
  if (!port) throw new Error('端口必须是 1-65535 的单个端口或范围（如 8000-8010）');
  const family = ['ipv6', 'ipv4', 'any'].includes(input.family) ? input.family : 'ipv6';
  const source = String(input.source || '').trim();
  if (!validCidr(source)) throw new Error('来源地址格式不正确');
  return { name, zone, proto, port, family, source, enabled: input.enabled !== false };
}

function reloadFirewall() {
  const r = run('/etc/init.d/firewall', ['reload'], 30000);
  return { ok: r.ok, out: r.out, err: r.err };
}

function createRule(input) {
  const r = normalizeNewRule(input);
  const id = `v6panel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const commands = [
    ['set', `firewall.${id}=rule`],
    ['set', `firewall.${id}.name=${r.name}`],
    ['set', `firewall.${id}.src=${r.zone}`],
    ['set', `firewall.${id}.proto=${r.proto}`],
    ['set', `firewall.${id}.dest_port=${r.port}`],
    ['set', `firewall.${id}.family=${r.family}`],
    ['set', `firewall.${id}.target=ACCEPT`],
    ['set', `firewall.${id}.enabled=${r.enabled ? '1' : '0'}`]
  ];
  if (r.source) commands.push(['set', `firewall.${id}.src_ip=${r.source}`]);
  for (const args of commands) {
    const res = run('uci', args, 5000);
    if (!res.ok) return { ok: false, error: res.err || res.out, section: id };
  }
  const commit = run('uci', ['commit', 'firewall'], 5000);
  if (!commit.ok) return { ok: false, error: commit.err || commit.out, section: id };
  const reload = reloadFirewall();
  return { ok: reload.ok, section: id, error: reload.ok ? '' : (reload.err || reload.out), reload };
}

function deleteRule(section) {
  if (!/^v6panel_[a-zA-Z0-9_]+$/.test(section)) return { ok: false, error: '只能删除面板创建的规则' };
  const del = run('uci', ['delete', `firewall.${section}`], 5000);
  if (!del.ok) return { ok: false, error: del.err || del.out };
  const commit = run('uci', ['commit', 'firewall'], 5000);
  if (!commit.ok) return { ok: false, error: commit.err || commit.out };
  const reload = reloadFirewall();
  return { ok: reload.ok, error: reload.ok ? '' : (reload.err || reload.out), reload };
}

function toggleRule(section, enabled) {
  const sections = parseUciShow();
  if (!sections || !sections.has(section)) return { ok: false, error: '规则不存在' };
  const sec = sections.get(section);
  if (sec.type !== 'rule') return { ok: false, error: '不是防火墙规则' };
  if (CORE_SECTIONS.has(section)) return { ok: false, error: '面板核心规则不能关闭' };
  const r = run('uci', ['set', `firewall.${section}.enabled=${enabled ? '1' : '0'}`], 5000);
  if (!r.ok) return { ok: false, error: r.err || r.out };
  const commit = run('uci', ['commit', 'firewall'], 5000);
  if (!commit.ok) return { ok: false, error: commit.err || commit.out };
  const reload = reloadFirewall();
  return { ok: reload.ok, error: reload.ok ? '' : (reload.err || reload.out), reload };
}

function ensureCore() {
  const changes = [];
  const sections = parseUciShow() || new Map();
  const set = (key, value) => {
    const cur = run('uci', ['-q', 'get', `firewall.${key}`], 4000);
    if (cur.ok && cur.out === String(value)) return true;
    const r = run('uci', ['set', `firewall.${key}=${value}`], 5000);
    if (r.ok) changes.push(`${key}=${value}`);
    return r.ok;
  };

  set('@zone[1].input', 'REJECT');
  set('@zone[1].forward', 'REJECT');
  set('usb5g.input', 'REJECT');
  set('usb5g.forward', 'REJECT');

  const core = [
    {
      id: 'v6proxy_wan', name: 'IPv6 reverse proxy (WAN)', src: 'wan', proto: 'tcp',
      dest_port: '18443', family: 'ipv6', target: 'ACCEPT', enabled: '1'
    },
    {
      id: 'v6proxy_usb5g', name: 'IPv6 reverse proxy (5G WAN)', src: 'usb5g', proto: 'tcp',
      dest_port: '18443', family: 'ipv6', target: 'ACCEPT', enabled: '1'
    },
    {
      id: 'tailscale_wan', name: 'Tailscale direct UDP', src: 'wan', proto: 'udp',
      dest_port: '41641', family: 'ipv6', target: 'ACCEPT', enabled: '1'
    },
    {
      id: 'tailscale_usb5g', name: 'Tailscale direct UDP (5G)', src: 'usb5g', proto: 'udp',
      dest_port: '41641', family: 'ipv6', target: 'ACCEPT', enabled: '1'
    }
  ];
  for (const r of core) {
    if (!sections.has(r.id)) {
      const create = run('uci', ['set', `firewall.${r.id}=rule`], 5000);
      if (create.ok) changes.push(`firewall.${r.id}=rule`);
    }
    set(`${r.id}.name`, r.name);
    set(`${r.id}.src`, r.src);
    set(`${r.id}.proto`, r.proto);
    set(`${r.id}.dest_port`, r.dest_port);
    set(`${r.id}.family`, r.family);
    set(`${r.id}.target`, r.target);
    set(`${r.id}.enabled`, r.enabled);
  }

  if (!changes.length) return { ok: true, changed: false, changes: [] };
  const commit = run('uci', ['commit', 'firewall'], 5000);
  if (!commit.ok) return { ok: false, changed: true, changes, error: commit.err || commit.out };
  const reload = reloadFirewall();
  return { ok: reload.ok, changed: true, changes, error: reload.ok ? '' : (reload.err || reload.out) };
}

module.exports = {
  CORE_SECTIONS,
  getFirewallInfo,
  getRules,
  getPolicies,
  allowedPorts,
  createRule,
  deleteRule,
  toggleRule,
  ensureCore,
  reloadFirewall,
  normalizeNewRule
};
