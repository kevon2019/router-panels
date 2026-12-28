'use strict';

const fs = require('fs');
const path = require('path');
const { X509Certificate } = require('crypto');
const { BASE, run, readText, writeAtomic, nowLocal } = require('./common');
const { loadState } = require('./state');
const { getWanInfo } = require('./wan');
const { readMappingStatus, readCfCredentials, syncMappings } = require('./dns');
const {
  MAPPING_FILE, DEFAULT_FILE, PANEL_FILE, generateMappingsContent,
  writeDefaultServer, writePanelServer, nginxTest, ensureProxyContainer, applyMappings
} = require('./nginx');
const { getFirewallInfo, ensureCore, reloadFirewall } = require('./firewall');

const DDNS_STATUS_FILE = path.join(BASE, 'ddns-v6.status.json');
const MDNS_STATUS_FILE = path.join(BASE, 'mapping-dns.status.json');
const CERT_FILE = path.join(BASE, 'certs', 'fullchain.pem');
const HTPASSWD_FILE = path.join(BASE, 'conf.d', 'htpasswd');

function certInfo() {
  try {
    const pem = readText(CERT_FILE).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    if (!pem) return null;
    const cert = new X509Certificate(pem[0]);
    const validTo = new Date(cert.validTo);
    return {
      subject: cert.subject.replace(/\n/g, ' | '),
      validTo: cert.validTo,
      daysLeft: Math.floor((validTo.getTime() - Date.now()) / 86400000)
    };
  } catch {
    return null;
  }
}

function fileAgeSeconds(file) {
  try { return (Date.now() - fs.statSync(file).mtimeMs) / 1000; } catch { return null; }
}

function listeningPorts() {
  const set = new Set();
  const r = run('netstat', ['-lntp'], 5000);
  if (!r.ok) return set;
  for (const line of r.out.split('\n')) {
    if (!/\bLISTEN\b/.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const port = parts[3].slice(parts[3].lastIndexOf(':') + 1);
    if (/^\d+$/.test(port)) set.add(port);
  }
  return set;
}

function tailscaleInfo() {
  const r = run('/usr/sbin/tailscale', ['status', '--json'], 10000);
  if (!r.ok) return { ok: false, detail: r.err || 'tailscale status failed' };
  let data;
  try { data = JSON.parse(r.out); } catch { return { ok: false, detail: 'tailscale status 返回非 JSON' }; }
  const p = run('/usr/sbin/tailscale', ['debug', 'prefs'], 10000);
  let prefs = {};
  try { prefs = JSON.parse(p.out || '{}'); } catch { /* ignore */ }
  const state = data.BackendState || 'Unknown';
  const health = Array.isArray(data.Health) ? data.Health : [];
  return {
    ok: state === 'Running' && health.length === 0,
    state,
    health,
    hostname: data.Self && data.Self.HostName,
    ips: data.Self && data.Self.TailscaleIPs,
    advertised: Array.isArray(prefs.AdvertiseRoutes) ? prefs.AdvertiseRoutes : []
  };
}

function backendCheck(url) {
  const r = run('/usr/bin/curl', ['-ksS', '-o', '/dev/null', '--max-time', '5', '-w', '%{http_code}', url], 8000);
  if (!r.ok) return { ok: false, detail: r.err || r.out || '连接失败' };
  return { ok: true, detail: `HTTP ${r.out}` };
}

function localAccessCheck(host) {
  const r = run('/usr/bin/curl', [
    '-6', '-sS', '--noproxy', '*', '-o', '/dev/null', '--max-time', '6',
    '--cacert', CERT_FILE, '-w', '%{http_code} %{remote_ip}', `https://${host}:18443/`
  ], 10000);
  if (!r.ok) return { ok: false, detail: (r.err || r.out || '连接失败').slice(-240) };
  const [code, ip] = r.out.split(/\s+/);
  return { ok: /^\d{3}$/.test(code) && code !== '000', detail: `HTTP ${code} ${ip || ''}`.trim() };
}

function ensureLocalDnsBypass(domain) {
  const file = '/etc/dnsmasq.conf';
  const marker = `server=/${domain}/`;
  const old = readText(file);
  if (old.includes(marker)) return { ok: true, changed: false };
  const mode = fs.existsSync(file) ? (fs.statSync(file).mode & 0o777) : 0o644;
  const lines = [
    '',
    "# QWRT v6 access panel: bypass OpenBox's IPv4-only DNS strategy for direct IPv6 mapping hosts.",
    `server=/${domain}/223.5.5.5`,
    `server=/${domain}/1.1.1.1`,
    ''
  ].join('\n');
  writeAtomic(file, old.endsWith('\n') ? old + lines : old + '\n' + lines, mode);
  const test = run('/usr/sbin/dnsmasq', ['--test', '-C', '/var/etc/dnsmasq.conf.cfg01411c'], 10000);
  if (!test.ok) {
    writeAtomic(file, old, mode);
    return { ok: false, changed: true, error: test.err || test.out };
  }
  const restart = run('/etc/init.d/dnsmasq', ['restart'], 20000);
  return { ok: restart.ok, changed: true, error: restart.ok ? '' : (restart.err || restart.out) };
}

function basicChecks() {
  const checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok: !!ok, detail: detail || '' });

  let state = null;
  try { state = loadState(); } catch { /* ignore */ }
  add('state', '面板状态文件', state && Array.isArray(state.mappings), state ? `${state.mappings.length} 条映射` : '无法读取');
  add('provider', 'Cloudflare 凭证', !!readCfCredentials(), readCfCredentials() ? '已配置' : '缺少 cloudflare.env');
  add('nginx-container', 'Nginx 代理容器', run('/usr/bin/docker', ['inspect', '-f', '{{.State.Running}}', 'v6-proxy'], 8000).out === 'true', 'v6-proxy');
  const nt = nginxTest();
  add('nginx-config', 'Nginx 配置语法', nt.ok, nt.ok ? 'nginx -t 通过' : (nt.err || nt.out));
  const ports = listeningPorts();
  add('proxy-port', 'IPv6 反代端口 18443', ports.has('18443'), 'TCP');
  add('panel-port', '面板后端 18090', ports.has('18090'), '仅本机监听');
  add('panel-auth', '面板登录文件', fs.existsSync(HTPASSWD_FILE), HTPASSWD_FILE);
  add('default-conf', '默认站点配置', fs.existsSync(DEFAULT_FILE), DEFAULT_FILE);
  add('panel-conf', '面板站点配置', fs.existsSync(PANEL_FILE), PANEL_FILE);

  const fw = getFirewallInfo();
  const policyOk = fw.policies.wan.input === 'REJECT' && fw.policies.wan.forward === 'REJECT' &&
    fw.policies.usb5g.input === 'REJECT' && fw.policies.usb5g.forward === 'REJECT';
  add('firewall-policy', 'WAN 入站默认拒绝', policyOk,
    `wan=${fw.policies.wan.input}/${fw.policies.wan.forward}, usb5g=${fw.policies.usb5g.input}/${fw.policies.usb5g.forward}`);
  const proxyAllow = fw.allowed.some(a => a.proto === 'tcp' && a.port === '18443');
  add('firewall-18443', '18443/tcp 已放行', proxyAllow, '');
  const tsAllow = fw.allowed.some(a => a.proto === 'udp' && a.port === '41641');
  add('firewall-41641', 'Tailscale 41641/udp 已放行', tsAllow, '');

  const ddnsAge = fileAgeSeconds(DDNS_STATUS_FILE);
  add('ddns-status', 'DDNS 状态新鲜', ddnsAge != null && ddnsAge < 240,
    ddnsAge == null ? '无状态文件' : `${Math.round(ddnsAge)} 秒前更新`);

  const mapStatus = readMappingStatus();
  const mapAge = fileAgeSeconds(MDNS_STATUS_FILE);
  add('mapping-dns-status', '映射 AAAA 状态新鲜', mapAge != null && mapAge < 240 && !mapStatus.error,
    mapStatus.error || (mapAge == null ? '无状态文件' : `${Math.round(mapAge)} 秒前更新`));

  const cron = readText('/etc/crontabs/root');
  add('cron-ddns', 'DDNS 定时任务', cron.includes('/mnt/data/v6-access/ddns-v6.sh'), '');
  add('cron-acme', '证书续期定时任务', cron.includes('/mnt/data/v6-access/acme-renew.sh'), '');

  const c = certInfo();
  add('cert', 'TLS 证书', !!c && c.daysLeft > 20,
    c ? `${c.subject}，剩余 ${c.daysLeft} 天` : '未读取到证书');

  const ts = tailscaleInfo();
  add('tailscale', 'Tailscale 运行/健康', ts.ok, ts.detail || `${ts.state || ''}；Health=${(ts.health || []).length}`);
  add('tailscale-route', 'Tailscale 已广播子网路由', Array.isArray(ts.advertised) && ts.advertised.includes('192.168.1.0/24'),
    (ts.advertised || []).join(', '));

  if (state) {
    const file = fs.existsSync(MAPPING_FILE) ? readText(MAPPING_FILE) : '';
    const generated = generateMappingsContent(state);
    add('mapping-config', '映射配置已生成', file.trim() === generated.trim(), file.trim() === generated.trim() ? '' : '与状态不一致');
    for (const m of state.mappings) {
      if (!m.enabled) continue;
      const b = backendCheck(m.backend);
      const local = localAccessCheck(m.host);
      const dns = mapStatus.mappings && mapStatus.mappings[m.id];
      add(`mapping:${m.id}`, `映射 ${m.host}`, b.ok && local.ok && dns && dns.state === 'ok',
        `后端 ${b.detail}；本机 ${local.detail}；AAAA ${dns ? dns.state : '未同步'} ${dns && dns.selectedWans ? dns.selectedWans.join(',') : ''}`);
    }
  }

  return { ok: checks.every(c => c.ok), checkedAt: nowLocal(), checks };
}

function ensureCron() {
  const file = '/etc/crontabs/root';
  let text = readText(file);
  const add = line => {
    if (!text.includes(line)) {
      if (text && !text.endsWith('\n')) text += '\n';
      text += line + '\n';
    }
  };
  add('* * * * * /mnt/data/v6-access/ddns-v6.sh >/dev/null 2>&1');
  add('27 4 * * * /mnt/data/v6-access/acme-renew.sh >> /mnt/data/v6-access/acme-renew.log 2>&1');
  writeAtomic(file, text, 0o600);
  run('/etc/init.d/cron', ['reload'], 10000);
}

async function repair() {
  const actions = [];
  const step = (id, label, ok, detail) => actions.push({ id, label, ok: !!ok, detail: detail || '' });

  try {
    fs.mkdirSync(`${BASE}/backups`, { recursive: true });
    fs.mkdirSync(`${BASE}/logs`, { recursive: true });
    step('dirs', '目录检查', true, '');
  } catch (e) {
    step('dirs', '目录检查', false, e.message);
  }

  const proxy = ensureProxyContainer();
  step('container', '启动/确认 Nginx 容器', proxy.ok, proxy.error || '');
  if (proxy.ok) await new Promise(r => setTimeout(r, 1200));
  if (!fs.existsSync(DEFAULT_FILE)) { writeDefaultServer(); step('default-conf', '补写默认站点', true); }
  if (!fs.existsSync(PANEL_FILE)) { writePanelServer(); step('panel-conf', '补写面板站点', true); }
  const mapState = loadState();
  const mapResult = applyMappings(mapState);
  step('mappings', '生成并重载映射配置', mapResult.ok, mapResult.error || '');

  const fw = ensureCore();
  step('firewall', '修复 WAN 收口与核心放行规则', fw.ok, fw.changed ? (fw.changes || []).join(',') : (fw.error || '无需变更'));

  try { ensureCron(); step('cron', '修复面板定时任务', true); } catch (e) { step('cron', '修复面板定时任务', false, e.message); }

  const dnsFix = ensureLocalDnsBypass(loadState().domain);
  step('dns-local', '修复本机 IPv6 域名解析', dnsFix.ok, dnsFix.changed ? '已添加域名直连上游并重启 dnsmasq' : (dnsFix.error || '无需变更'));

  const ddns = run('/mnt/data/v6-access/ddns-v6.sh', [], 35000);
  step('ddns', '同步 WAN 通配 AAAA', ddns.ok, ddns.err.slice(-200));

  try {
    const sync = await syncMappings(true);
    step('map-dns', '同步映射 AAAA', !sync.error, sync.error || `${Object.keys(sync.mappings || {}).length} 条映射`);
  } catch (e) {
    step('map-dns', '同步映射 AAAA', false, e.message);
  }

  const cert = certInfo();
  if (cert && cert.daysLeft < 20) {
    const renew = run('/mnt/data/v6-access/acme-renew.sh', [], 120000);
    step('cert', '续期证书', renew.ok, renew.err.slice(-200));
  } else {
    step('cert', '证书检查', cert && cert.daysLeft > 20, cert ? `剩余 ${cert.daysLeft} 天` : '证书不存在');
  }

  const t = nginxTest();
  step('nginx-test', 'Nginx 配置检查', t.ok, t.ok ? '通过' : (t.err || t.out));

  const ts = tailscaleInfo();
  if (!ts.ok) {
    const r = run('/etc/init.d/tailscale', ['restart'], 30000);
    step('tailscale', '重启/修复 Tailscale', r.ok, ts.detail || (ts.state || ''));
  } else {
    step('tailscale', 'Tailscale 健康', true, ts.state || '');
  }

  const after = basicChecks();
  return { ok: after.ok, repairedAt: nowLocal(), actions, checks: after.checks };
}

module.exports = { basicChecks, repair, certInfo, tailscaleInfo, backendCheck, ensureLocalDnsBypass };
