'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { readText, readJson, nowLocal } = require('./common');
const { loadState, saveState } = require('./state');
const { readCfCredentials } = require('./dns');

const ACTIVE_FILE = '/etc/cloudflared/active';
const HOSTNAMES_FILE = '/etc/cloudflared/hostnames.txt';
const LOCAL_INGRESS = '/etc/nexa-signal/cloudflared-ingress-backup.json';
let accountCache = null;

async function cfGet(token, apiPath) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${apiPath}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Cloudflare HTTP ${res.status}: 非 JSON`); }
  if (!data.success) {
    throw new Error((data.errors && data.errors.map(e => e.message).join('; ')) || `Cloudflare HTTP ${res.status}`);
  }
  return data;
}

function normalizeEntries(raw) {
  const out = [];
  const seen = new Set();
  for (const e of (raw || [])) {
    if (!e || !e.hostname || !e.service) continue;
    if (!/^https?:\/\//i.test(String(e.service))) continue;
    const hostname = String(e.hostname).toLowerCase().replace(/\.$/, '');
    const pathValue = e.path ? String(e.path) : '';
    const key = `${hostname}|${pathValue}|${e.service}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ hostname, service: String(e.service), path: pathValue });
  }
  return out;
}

async function fetchLiveIngress() {
  const cred = readCfCredentials();
  if (!cred) throw new Error('缺少 Cloudflare API 凭证');
  const token = cred.token;
  const active = readText(ACTIVE_FILE).trim() || 'router-tunnel';
  if (!accountCache) {
    const zone = await cfGet(token, `/zones/${cred.zone}`);
    accountCache = zone.result && zone.result.account && zone.result.account.id;
    if (!accountCache) throw new Error('无法获取 Cloudflare 账户 ID');
  }
  const list = await cfGet(token, `/accounts/${accountCache}/cfd_tunnel?is_deleted=false`);
  const tunnels = list.result || [];
  const tunnel = tunnels.find(t => t.name === active) || tunnels.find(t => t.status === 'healthy');
  if (!tunnel) throw new Error(`找不到活动隧道 ${active}`);
  const conf = await cfGet(token, `/accounts/${accountCache}/cfd_tunnel/${tunnel.id}/configurations`);
  const result = conf.result || {};
  const ingress = (result.config && result.config.ingress) || result.ingress || [];
  return { source: 'cloudflare-api', tunnel: tunnel.name, entries: normalizeEntries(ingress) };
}

function readLocalIngress() {
  const data = readJson(LOCAL_INGRESS);
  if (!data || !Array.isArray(data.ingress)) throw new Error('没有可用的本地 CF Tunnel 映射备份');
  const st = fs.statSync(LOCAL_INGRESS);
  const active = readText(ACTIVE_FILE).trim() || 'router-tunnel';
  return {
    source: 'local-backup',
    tunnel: active,
    fileMtime: st.mtime.toISOString(),
    entries: normalizeEntries(data.ingress)
  };
}

async function getCfIngress() {
  try {
    const live = await fetchLiveIngress();
    return { ok: true, fetchedAt: new Date().toISOString(), ...live };
  } catch (liveError) {
    try {
      const local = readLocalIngress();
      return {
        ok: true,
        fetchedAt: new Date().toISOString(),
        apiError: liveError.message || String(liveError),
        ...local
      };
    } catch (localError) {
      throw new Error(`Cloudflare API: ${liveError.message || liveError}；本地备份: ${localError.message || localError}`);
    }
  }
}

function descriptions() {
  const map = new Map();
  for (const line of readText(HOSTNAMES_FILE).split('\n')) {
    const parts = line.split('|');
    if (parts.length >= 3) map.set(parts[0].trim().toLowerCase(), parts[2].trim());
  }
  return map;
}

function parsePort(service) {
  try {
    const u = new URL(service);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

function cfAppId(entry) {
  return 'cf_' + crypto.createHash('sha1')
    .update(`${entry.hostname}|${entry.path}|${entry.service}`)
    .digest('hex')
    .slice(0, 12);
}

function buildApp(entry, descMap, tunnelName) {
  const desc = descMap.get(entry.hostname);
  const label = entry.hostname.split('.')[0] || entry.hostname;
  const port = parsePort(entry.service);
  const publicPath = entry.path || '/';
  const name = desc || label;
  return {
    id: cfAppId(entry),
    name,
    group: 'CF Tunnel',
    desc: `${entry.hostname}${entry.path || ''} → ${entry.service}`,
    url: `https://${entry.hostname}${publicPath}`,
    internalUrl: entry.service,
    pkg: null,
    ports: port ? [port] : [],
    procs: [],
    source: 'cf-tunnel',
    cfHostname: entry.hostname,
    cfService: entry.service,
    cfPath: entry.path || null,
    cfTunnel: tunnelName
  };
}

async function syncCfApps() {
  const ingress = await getCfIngress();
  const descMap = descriptions();
  const imported = ingress.entries.map(e => buildApp(e, descMap, ingress.tunnel));
  const state = loadState();
  const manual = state.customApps.filter(a => a && a.source !== 'cf-tunnel');
  state.customApps = [...manual, ...imported];
  state.cfSync = {
    at: nowLocal(),
    source: ingress.source,
    tunnel: ingress.tunnel,
    count: imported.length
  };
  saveState(state);
  return {
    ok: true,
    source: ingress.source,
    tunnel: ingress.tunnel,
    imported: imported.length,
    apiError: ingress.apiError || '',
    fileMtime: ingress.fileMtime || null,
    entries: ingress.entries
  };
}

module.exports = { getCfIngress, syncCfApps, ACTIVE_FILE, LOCAL_INGRESS };
