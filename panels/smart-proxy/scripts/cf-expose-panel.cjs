'use strict';

// Expose the Smart Proxy Library panel through the active token-managed
// Cloudflare Tunnel.  This is the same API/backup pattern used by the existing
// systemguard helper: token from /mnt/data/v6-access/cloudflare.env, active
// tunnel from /etc/cloudflared/active, ingress backup in /etc/nexa-signal.
//
// Run: node /mnt/data/smart-proxy/scripts/cf-expose-panel.cjs \
//        [hostname] [service]
// Defaults: fenliu.example.com -> http://127.0.0.1:3037

const fs = require('node:fs');
const path = require('node:path');

const ENV = '/mnt/data/v6-access/cloudflare.env';
const BACKUP_DIR = '/mnt/data/v6-access/backups';
const LOCAL_INGRESS = '/etc/nexa-signal/cloudflared-ingress-backup.json';
const ACTIVE = '/etc/cloudflared/active';
const ALT_TUNNEL_TOKEN = '/etc/nexa-signal/cf-tunnel.token';
const ALT_DNS_TOKEN = '/etc/nexa-signal/cf-api.token';
const HOST = process.argv[2] || 'fenliu.example.com';
const SERVICE = process.argv[3] || 'http://127.0.0.1:3037';

function readEnv() {
  const text = fs.readFileSync(ENV, 'utf8');
  const pick = (name) => {
    const m = text.match(new RegExp('^\\s*export\\s+' + name + '=(.*)$', 'm'));
    return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : '';
  };
  const token = pick('CF_Token');
  const zone = pick('CF_Zone_ID');
  if (!token || !zone) throw new Error('缺少 CF_Token 或 CF_Zone_ID');
  return { token, zone };
}
function readToken(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}
async function cf(token, method, apiPath, body) {
  const res = await fetch('https://api.cloudflare.com/client/v4' + apiPath, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Cloudflare HTTP ${res.status}: non-JSON`); }
  if (!data.success) {
    const msg = (data.errors || []).map((e) => e.message || e.code).join('; ');
    throw new Error(`Cloudflare HTTP ${res.status}: ${msg || 'request failed'}`);
  }
  return data;
}
function sameEntry(a, b) {
  return (a.hostname || '') === (b.hostname || '') &&
    (a.path || '') === (b.path || '') &&
    (a.service || '') === (b.service || '');
}

(async () => {
  const cred = readEnv();
  const altTunnel = readToken(ALT_TUNNEL_TOKEN);
  const altDns = readToken(ALT_DNS_TOKEN);
  const zoneResp = await cf(cred.token, 'GET', `/zones/${cred.zone}`);
  const zoneName = zoneResp.result.name;
  const account = zoneResp.result.account.id;

  const tunnels = await cf(cred.token, 'GET', `/accounts/${account}/cfd_tunnel?is_deleted=false`);
  const activeName = fs.existsSync(ACTIVE) ? fs.readFileSync(ACTIVE, 'utf8').trim() : 'router-tunnel';
  const tunnel = (tunnels.result || []).find((t) => t.name === activeName) ||
    (tunnels.result || []).find((t) => t.name === 'router-tunnel');
  if (!tunnel) throw new Error('找不到活动隧道 ' + activeName);

  const confPath = `/accounts/${account}/cfd_tunnel/${tunnel.id}/configurations`;
  const conf = await cf(cred.token, 'GET', confPath);
  const oldConfig = (conf.result && conf.result.config) || {};
  const oldIngress = Array.isArray(oldConfig.ingress) ? oldConfig.ingress : [];
  const current = oldIngress.filter((e) => e && e.hostname === HOST);
  if (current.some((e) => e.path)) {
    throw new Error('目标主机已有 path 级 ingress 规则，拒绝覆盖: ' + HOST);
  }
  const desired = [{ hostname: HOST, service: SERVICE }];
  const identical = current.length === desired.length &&
    desired.every((d) => current.some((c) => sameEntry(c, d)));

  if (identical) {
    console.log('ingress 已存在且正确:', HOST, '->', SERVICE);
  } else {
    const without = oldIngress.filter((e) => !e || e.hostname !== HOST);
    let catchall = -1;
    for (let i = without.length - 1; i >= 0; i--) {
      const e = without[i];
      if (e && !e.hostname && e.service && /^http_status:/.test(e.service)) {
        catchall = i;
        break;
      }
    }
    if (catchall < 0) catchall = without.length;
    const nextIngress = [...without.slice(0, catchall), ...desired, ...without.slice(catchall)];
    const nextConfig = { ...oldConfig, ingress: nextIngress };

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(
      BACKUP_DIR,
      `cloudflared-ingress-${HOST.replace(/[^a-z0-9.-]/gi, '_')}-${stamp}.json`,
    );
    fs.writeFileSync(backup, JSON.stringify(oldConfig, null, 2) + '\n', { mode: 0o600 });
    console.log('已备份远端 ingress:', backup);

    try {
      await cf(cred.token, 'PUT', confPath, { config: nextConfig });
    } catch (e) {
      if (altTunnel && /HTTP (401|403)/.test(e.message)) {
        console.log('主 token 无 tunnel 写权限，改用 cf-tunnel.token');
        await cf(altTunnel, 'PUT', confPath, { config: nextConfig });
      } else {
        throw e;
      }
    }
    console.log('已写入 ingress:', HOST, '->', SERVICE);
  }

  // Keep the local ingress backup in sync with the live tunnel config.
  const live = await cf(cred.token, 'GET', confPath);
  const liveConfig = (live.result && live.result.config) || {};
  if (liveConfig.ingress) {
    fs.writeFileSync(LOCAL_INGRESS, JSON.stringify(liveConfig, null, 2) + '\n', { mode: 0o600 });
    console.log('已更新本地 ingress 备份');
  }

  // DNS: the common setup is a proxied wildcard CNAME to the tunnel.  Only
  // create an exact CNAME when there is neither a correct wildcard nor an
  // existing exact record; never overwrite unrelated records.
  const target = `${tunnel.id}.cfargotunnel.com`;
  const exact = await cf(cred.token, 'GET',
    `/zones/${cred.zone}/dns_records?name=${encodeURIComponent(HOST)}&per_page=100`);
  const wild = await cf(cred.token, 'GET',
    `/zones/${cred.zone}/dns_records?name=${encodeURIComponent('*.' + zoneName)}&per_page=100`);
  const exactRecords = exact.result || [];
  const wildRecords = wild.result || [];
  const wildcard = wildRecords.find((r) => r.type === 'CNAME' && r.name === '*.' + zoneName &&
    String(r.content || '').toLowerCase() === target.toLowerCase() && r.proxied === true);
  const exactCname = exactRecords.find((r) => r.type === 'CNAME' && r.name === HOST);
  if (wildcard) {
    console.log('DNS 已由通配 CNAME 覆盖:', `*.${zoneName}`, '->', target, 'proxied');
  } else if (exactCname) {
    if (String(exactCname.content || '').toLowerCase() === target.toLowerCase() && exactCname.proxied === true) {
      console.log('DNS CNAME 已存在且正确');
    } else {
      console.log('DNS 已有 CNAME 但内容不同，保持不改:', exactCname.content, 'proxied=' + exactCname.proxied);
    }
  } else if (exactRecords.length) {
    console.log('DNS 已有其他记录，保持不改:', exactRecords.map((r) => r.type + ':' + r.name).join(', '));
  } else {
    const body = { type: 'CNAME', name: HOST, content: target, proxied: true, ttl: 1, comment: 'Smart Proxy Library panel' };
    try {
      await cf(cred.token, 'POST', `/zones/${cred.zone}/dns_records`, body);
    } catch (e) {
      if (altDns && /HTTP (401|403)/.test(e.message)) {
        await cf(altDns, 'POST', `/zones/${cred.zone}/dns_records`, body);
      } else {
        throw e;
      }
    }
    console.log('已创建 DNS CNAME:', HOST, '->', target);
  }

  console.log('完成:', HOST, 'tunnel=' + tunnel.name);
})().catch((err) => {
  console.error('失败:', err.message || String(err));
  process.exit(1);
});
