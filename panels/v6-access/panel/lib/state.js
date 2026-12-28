'use strict';

const path = require('path');
const crypto = require('crypto');
const { BASE, readJson, writeAtomic } = require('./common');

const STATE_FILE = path.join(BASE, 'panel', 'state.json');
const WAN_MODES = ['auto', 'all', 'Wan10086', 'Wan10010', 'Wan5G'];
const MAPPING_MODES = ['inherit', ...WAN_MODES];

function defaultState() {
  return {
    version: 1,
    domain: 'v6.example.com',
    globalWanMode: 'auto',
    customApps: [],
    mappings: [
      {
        id: 'test',
        name: 'IPv6 链路测试',
        host: 'test.v6.example.com',
        backend: 'http://127.0.0.1/v6test/',
        wanMode: 'all',
        enabled: true
      }
    ]
  };
}

function uniqueId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const out = {
    version: 1,
    domain: typeof s.domain === 'string' && s.domain ? s.domain : 'v6.example.com',
    globalWanMode: WAN_MODES.includes(s.globalWanMode) ? s.globalWanMode : 'auto',
    customApps: Array.isArray(s.customApps) ? s.customApps.filter(a => a && a.id && a.name) : [],
    mappings: [],
    cfSync: null
  };
  if (s.cfSync && typeof s.cfSync === 'object') {
    out.cfSync = {
      at: String(s.cfSync.at || ''),
      source: String(s.cfSync.source || ''),
      tunnel: String(s.cfSync.tunnel || ''),
      count: Number(s.cfSync.count || 0)
    };
  }
  const seen = new Set();
  for (const m of (Array.isArray(s.mappings) ? s.mappings : [])) {
    if (!m || !m.id || !m.host || !m.backend) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const host = String(m.host).toLowerCase();
    const aliases = [];
    for (const raw of (Array.isArray(m.aliases) ? m.aliases : [])) {
      const alias = String(raw || '').trim().toLowerCase();
      if (!alias || alias === host || aliases.includes(alias)) continue;
      if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(alias)) continue;
      aliases.push(alias);
    }
    out.mappings.push({
      id: String(m.id),
      name: String(m.name || m.host),
      host,
      backend: String(m.backend),
      wanMode: MAPPING_MODES.includes(m.wanMode) ? m.wanMode : 'inherit',
      enabled: m.enabled !== false,
      aliases
    });
  }
  return out;
}

function ensureState() {
  const current = readJson(STATE_FILE);
  if (current) return normalizeState(current);
  const s = defaultState();
  writeAtomic(STATE_FILE, JSON.stringify(s, null, 2) + '\n', 0o600);
  return s;
}

function loadState() {
  return normalizeState(readJson(STATE_FILE) || defaultState());
}

function saveState(state) {
  const s = normalizeState(state);
  writeAtomic(STATE_FILE, JSON.stringify(s, null, 2) + '\n', 0o600);
  return s;
}

module.exports = {
  STATE_FILE,
  WAN_MODES,
  MAPPING_MODES,
  defaultState,
  uniqueId,
  normalizeState,
  ensureState,
  loadState,
  saveState
};
