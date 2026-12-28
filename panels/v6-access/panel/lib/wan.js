'use strict';

const { BASE, readJson, isGlobalIPv6 } = require('./common');
const { WAN_MODES } = require('./state');

function getDdnsStatus() {
  return readJson(`${BASE}/ddns-v6.status.json`) || { wans: [] };
}

function getScheduler() {
  return readJson('/var/run/wan-scheduler.json') || { ifaces: [] };
}

function getWanInfo() {
  const ddns = getDdnsStatus();
  const sched = getScheduler();
  const wans = (ddns.wans || []).map(w => ({
    name: w.name,
    interface: w.interface || '',
    ipv6: w.ipv6 || '',
    state: w.state || 'unknown',
    action: w.action || 'noop',
    recordId: w.record_id || ''
  }));
  const lines = (sched.ifaces || []).map(x => ({
    name: x.name,
    state: x.state || 'unknown',
    mwan3: x.mwan3 || 'unknown',
    weight: Number(x.weight || 0),
    domRttMs: Number(x.domRttMs || 0),
    nodeConnectMs: Number(x.nodeConnectMs || 0),
    lossPct: Number(x.lossPct || 0)
  }));
  const candidates = wans.filter(w => w.state === 'ok' && isGlobalIPv6(w.ipv6));
  const lineByName = new Map(lines.map(l => [l.name, l]));
  let best = null;
  let bestScore = -Infinity;
  for (const wan of candidates) {
    const line = lineByName.get(wan.name) || {};
    const weight = Number(line.weight || 0);
    const rtt = Number(line.domRttMs || 0);
    const up = line.state !== 'down' && line.mwan3 !== 'offline';
    const score = (up ? 1e6 : 0) + weight * 1000 + (rtt > 0 ? (1000 - Math.min(1000, rtt)) : 0);
    if (score > bestScore) {
      bestScore = score;
      best = wan.name;
    }
  }
  return {
    updated: ddns.updated || null,
    wans,
    lines,
    candidates: candidates.map(w => w.name),
    bestWan: best,
    preferredWan: candidates.includes('Wan10086') ? 'Wan10086' : (candidates[0] ? candidates[0].name : null)
  };
}

function effectiveMode(mode, globalMode) {
  const m = mode && mode !== 'inherit' ? mode : globalMode;
  return WAN_MODES.includes(m) ? m : 'auto';
}

function chooseWans(mode, globalMode, info) {
  const m = effectiveMode(mode, globalMode);
  const available = info.candidates || [];
  if (m === 'auto') {
    if (info.bestWan) return [info.bestWan];
    return info.preferredWan ? [info.preferredWan] : [];
  }
  if (m === 'all') return [...available];
  if (available.includes(m)) return [m];
  return [];
}

function describeLine(name, info) {
  return info.lines.find(l => l.name === name) || null;
}

module.exports = { getWanInfo, getDdnsStatus, getScheduler, effectiveMode, chooseWans, describeLine };
