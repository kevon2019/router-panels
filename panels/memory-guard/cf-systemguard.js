'use strict';

// Add / refresh the systemguard.example.com ingress rules in the active
// token-mode Cloudflare Tunnel. Run with: node cf-systemguard.js

const fs = require('fs');
const path = require('path');

const ENV = '/mnt/data/v6-access/cloudflare.env';
const BACKUP_DIR = '/mnt/data/v6-access/backups';
const LOCAL_INGRESS = '/etc/nexa-signal/cloudflared-ingress-backup.json';
const ACTIVE = '/etc/cloudflared/active';
const HOST = 'systemguard.example.com';
const SERVICE = 'http://127.0.0.1:80';
const DESIRED = [
  { hostname: HOST, path: '^/$', service: SERVICE },
  { hostname: HOST, path: '^/guard(/.*)?$', service: SERVICE },
  { hostname: HOST, path: '^/cgi-bin/guard$', service: SERVICE }
];

function readEnv() {
  const text = fs.readFileSync(ENV, 'utf8');
  const token = (text.match(/^\s*export\s+CF_Token=(.*)$/m) || [])[1];
  const zone = (text.match(/^\s*export\s+CF_Zone_ID=(.*)$/m) || [])[1];
  if (!token || !zone) throw new Error('缺少 CF_Token 或 CF_Zone_ID');
  return {
    token: token.trim().replace(/^['"]|['"]$/g, ''),
    zone: zone.trim().replace(/^['"]|['"]$/g, '')
  };
}

async function cf(cred, method, apiPath, body) {
  const res = await fetch('https://api.cloudflare.com/client/v4' + apiPath, {
    method: method || 'GET',
    headers: {
      Authorization: `Bearer ${cred.token}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Cloudflare HTTP ${res.status}: non-JSON`); }
  if (!data.success) {
    const msg = (data.errors || []).map(e => e.message || e.code).join('; ');
    throw new Error(`Cloudflare HTTP ${res.status}: ${msg || 'request failed'}`);
  }
  return data;
}

function normalize(entry) {
  return {
    hostname: entry.hostname || '',
    path: entry.path || '',
    service: entry.service || ''
  };
}

function sameEntry(a, b) {
  const x = normalize(a), y = normalize(b);
  return x.hostname === y.hostname && x.path === y.path && x.service === y.service;
}

async function ensureDns(cred, tunnelId) {
  const fqdn = 'systemguard.example.com';
  const target = `${tunnelId}.cfargotunnel.com`;
  const list = await cf(cred, 'GET', `/zones/${cred.zone}/dns_records?name=${encodeURIComponent(fqdn)}&per_page=100`);
  const records = list.result || [];
  const cname = records.find(r => r.type === 'CNAME' && r.name === fqdn);
  if (cname) {
    if (String(cname.content || '').toLowerCase() === target.toLowerCase() && cname.proxied === true) {
      console.log('DNS CNAME 已存在且正确');
    } else {
      console.log('DNS 已有记录但内容不同，保持不改:', cname.type, cname.content, 'proxied=' + cname.proxied);
    }
    return;
  }
  if (records.length) {
    console.log('DNS 已有其他类型记录，保持不改');
    return;
  }
  await cf(cred, 'POST', `/zones/${cred.zone}/dns_records`, {
    type: 'CNAME',
    name: fqdn,
    content: target,
    proxied: true,
    ttl: 1,
    comment: 'systemguard panel'
  });
  console.log('已创建 DNS CNAME:', fqdn, '->', target);
}

(async () => {
  const cred = readEnv();
  const zone = await cf(cred, 'GET', `/zones/${cred.zone}`);
  const account = zone.result && zone.result.account && zone.result.account.id;
  if (!account) throw new Error('无法获取 Cloudflare account id');

  const tunnels = await cf(cred, 'GET', `/accounts/${account}/cfd_tunnel?is_deleted=false`);
  const activeName = fs.existsSync(ACTIVE) ? fs.readFileSync(ACTIVE, 'utf8').trim() : 'router-tunnel';
  const tunnel = (tunnels.result || []).find(t => t.name === activeName) ||
    (tunnels.result || []).find(t => t.name === 'router-tunnel');
  if (!tunnel) throw new Error('找不到活动隧道 ' + activeName);

  const confPath = `/accounts/${account}/cfd_tunnel/${tunnel.id}/configurations`;
  const conf = await cf(cred, 'GET', confPath);
  const oldConfig = (conf.result && conf.result.config) || {};
  const oldIngress = Array.isArray(oldConfig.ingress) ? oldConfig.ingress : [];
  const current = oldIngress.filter(e => e.hostname === HOST);

  // Idempotent: skip the API write if the desired hostname rules are present.
  if (current.length === DESIRED.length && DESIRED.every(d => current.some(c => sameEntry(c, d)))) {
    console.log('systemguard ingress 已存在，无需修改');
  } else {
    const without = oldIngress.filter(e => e.hostname !== HOST);
    let catchallIndex = -1;
    for (let i = without.length - 1; i >= 0; i--) {
      if (!without[i].hostname && without[i].service && /^http_status:/.test(without[i].service)) {
        catchallIndex = i;
        break;
      }
    }
    if (catchallIndex < 0) catchallIndex = without.length;
    const base = without.slice(0, catchallIndex);
    const tail = without.slice(catchallIndex);
    const nextIngress = [...base, ...DESIRED, ...tail];
    const nextConfig = { ...oldConfig, ingress: nextIngress };

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(BACKUP_DIR, `cloudflared-ingress-systemguard-${stamp}.json`);
    fs.writeFileSync(backup, JSON.stringify(oldConfig, null, 2) + '\n', { mode: 0o600 });
    console.log('已备份远端 ingress:', backup);

    await cf(cred, 'PUT', confPath, { config: nextConfig });
    console.log('已写入 systemguard ingress 规则');
    fs.writeFileSync(LOCAL_INGRESS, JSON.stringify(nextConfig, null, 2) + '\n', { mode: 0o600 });
    console.log('已更新本地 ingress 备份');
  }

  // Always refresh the local backup from the live config (even on idempotent runs).
  const live = await cf(cred, 'GET', confPath);
  const liveConfig = (live.result && live.result.config) || {};
  if (liveConfig.ingress) {
    fs.writeFileSync(LOCAL_INGRESS, JSON.stringify(liveConfig, null, 2) + '\n', { mode: 0o600 });
  }
  await ensureDns(cred, tunnel.id);
  console.log('完成：tunnel=' + tunnel.name + ' host=' + HOST);
})().catch(err => {
  console.error('失败:', err.message || String(err));
  process.exit(1);
});
