'use strict';

const { BASE, readText, readJson, writeAtomic, nowLocal } = require('./common');
const { loadState } = require('./state');
const { getWanInfo, chooseWans, effectiveMode } = require('./wan');

const CF_ENV_FILE = `${BASE}/cloudflare.env`;
const STATUS_FILE = `${BASE}/mapping-dns.status.json`;
let syncInFlight = null;

function readCfCredentials() {
  const text = readText(CF_ENV_FILE);
  const token = (text.match(/^\s*export\s+CF_Token=(.*)$/m) || [])[1];
  const zone = (text.match(/^\s*export\s+CF_Zone_ID=(.*)$/m) || [])[1];
  if (!token || !zone) return null;
  return {
    token: token.trim().replace(/^['"]|['"]$/g, ''),
    zone: zone.trim().replace(/^['"]|['"]$/g, '')
  };
}

async function cfRequest(cred, path, options = {}) {
  const url = `https://api.cloudflare.com/client/v4/zones/${cred.zone}${path}`;
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${cred.token}`,
      'Content-Type': 'application/json'
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Cloudflare HTTP ${res.status}: non-JSON response`); }
  if (!data.success) {
    throw new Error((data.errors && data.errors.map(e => e.message).join('; ')) || `Cloudflare HTTP ${res.status}`);
  }
  return data;
}

async function listAllAAAA(cred) {
  let page = 1;
  let totalPages = 1;
  const out = [];
  while (page <= totalPages) {
    const r = await cfRequest(cred, `/dns_records?type=AAAA&per_page=100&page=${page}`);
    out.push(...(r.result || []));
    totalPages = Number(r.result_info && r.result_info.total_pages) || 1;
    page++;
  }
  return out;
}

function mappingRecordComment(id) {
  return `v6svc:${id}`;
}

async function deleteRecord(cred, id) {
  await cfRequest(cred, `/dns_records/${id}`, { method: 'DELETE' });
}

async function createAAAA(cred, host, address, comment) {
  return cfRequest(cred, '/dns_records', {
    method: 'POST',
    body: { type: 'AAAA', name: host, content: address, ttl: 60, proxied: false, comment }
  });
}

function readMappingStatus() {
  return readJson(STATUS_FILE) || { updated: null, error: null, mappings: {} };
}

async function doSync() {
  const cred = readCfCredentials();
  if (!cred) {
    const status = { updated: nowLocal(), error: '缺少 Cloudflare 凭证', mappings: {} };
    writeAtomic(STATUS_FILE, JSON.stringify(status, null, 2) + '\n', 0o600);
    return status;
  }
  const state = loadState();
  const info = getWanInfo();
  const wanByName = new Map(info.wans.map(w => [w.name, w]));
  const records = await listAllAAAA(cred);
  const startCount = records.length;
  const tagged = records.filter(r => String(r.comment || '').startsWith('v6svc:'));
  const statusMappings = {};

  try {
    for (const m of state.mappings) {
      const selectedWans = m.enabled ? chooseWans(m.wanMode, state.globalWanMode, info) : [];
      const addresses = selectedWans.map(n => wanByName.get(n)).filter(w => w && w.ipv6).map(w => w.ipv6);
      const comment = mappingRecordComment(m.id);
      const current = tagged.filter(r => r.comment === comment);
      let action = 'noop';
      let stateName = m.enabled ? (addresses.length ? 'ok' : 'no-wan') : 'disabled';
      let error = null;

      const currentKeys = current.map(r => `${r.name}|${r.content}`).sort();
      const desiredKeys = addresses.map(a => `${m.host}|${a}`).sort();
      const same = currentKeys.length === desiredKeys.length && currentKeys.every((k, i) => k === desiredKeys[i]);
      if (!same) {
        try {
          for (const r of current) await deleteRecord(cred, r.id);
          for (const a of addresses) await createAAAA(cred, m.host, a, comment);
          action = addresses.length ? (current.length ? 'replaced' : 'created') : (current.length ? 'deleted' : 'noop');
        } catch (e) {
          stateName = 'error';
          error = e.message || String(e);
          action = 'error';
        }
      }

      statusMappings[m.id] = {
        host: m.host,
        name: m.name,
        wanMode: m.wanMode,
        effectiveMode: effectiveMode(m.wanMode, state.globalWanMode),
        selectedWans,
        addresses,
        action,
        state: stateName,
        error
      };
    }

    // Remove tagged records belonging to deleted mappings.
    const knownIds = new Set(state.mappings.map(m => m.id));
    for (const r of tagged) {
      const id = String(r.comment || '').slice('v6svc:'.length);
      if (!knownIds.has(id)) {
        await deleteRecord(cred, r.id);
      }
    }

    const status = {
      updated: nowLocal(),
      error: null,
      recordCount: startCount,
      mappings: statusMappings
    };
    writeAtomic(STATUS_FILE, JSON.stringify(status, null, 2) + '\n', 0o600);
    return status;
  } catch (e) {
    const status = {
      updated: nowLocal(),
      error: e.message || String(e),
      mappings: statusMappings
    };
    writeAtomic(STATUS_FILE, JSON.stringify(status, null, 2) + '\n', 0o600);
    return status;
  }
}

function syncMappings(force = false) {
  if (syncInFlight) {
    if (!force) return syncInFlight;
    return syncInFlight.catch(() => {}).then(() => syncMappings(true));
  }
  syncInFlight = doSync().finally(() => { syncInFlight = null; });
  return syncInFlight;
}

module.exports = { syncMappings, readMappingStatus, readCfCredentials };
