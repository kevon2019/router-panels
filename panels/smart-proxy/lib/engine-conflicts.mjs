// Read-only audit of the four proxy engines and the router's single data plane.
//
// The smart-proxy panel keeps OpenBox as the only active engine.  OpenClash,
// Passwall and ShadowSocksR Plus+ may be installed and may even keep their own
// rules, but they must never start concurrently with OpenBox.  This module
// checks the cheap, high-value invariants:
//   * no second engine running / enabled / auto-starting behind OpenBox
//   * no listening-port overlap between their configured ports
//   * the per-engine startup guards are still present (package updates can
//     overwrite /etc/init.d/* and hotplug scripts)
//   * dnsmasq still points at OpenBox's DNS inbound

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const GUARD_MARKER = 'SPLM_EXCLUSIVITY_GUARD';
const GUARD_BIN = '/usr/sbin/openbox-engine-running.sh';
const INIT_SCRIPTS = {
  openclash: '/etc/init.d/openclash',
  passwall: '/etc/init.d/passwall',
  shadowsocksr: '/etc/init.d/shadowsocksr',
};
const VALIDATION_SCRIPTS = {
  openclash: [
    '/usr/share/openclash/openclash.sh',
    '/usr/share/openclash/openclash_core.sh',
    '/usr/share/openclash/openclash_debug.sh',
  ],
  passwall: [
    '/usr/share/passwall/test.sh',
    '/usr/share/passwall/socks_auto_switch.sh',
  ],
};
const SSR_HOTPLUG = '/etc/hotplug.d/iface/99-ssrplus-pppoe';
const OPENBOX_CONFIG = '/opt/open-box/etc/config.json';
const ENGINE_NAMES = { openclash: 'OpenClash', passwall: 'Passwall', shadowsocksr: 'ShadowSocksR Plus+' };

function readFileSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function uciGet(key) {
  try { return execFileSync('uci', ['-q', 'get', key], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { return ''; }
}

function uciPort(key) {
  const n = Number(uciGet(key));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function openboxPorts() {
  try {
    const cfg = JSON.parse(fs.readFileSync(OPENBOX_CONFIG, 'utf8'));
    const ports = new Set();
    for (const ib of cfg.inbounds || []) {
      const p = Number(ib?.listen_port);
      if (Number.isInteger(p) && p > 0) ports.add(p);
    }
    const controller = cfg.experimental?.clash_api?.external_controller || '';
    const m = /:(\d+)\s*$/.exec(controller);
    if (m) ports.add(Number(m[1]));
    return [...ports].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

const PORT_KEYS = {
  openclash: [
    'openclash.config.http_port', 'openclash.config.socks_port', 'openclash.config.mixed_port',
    'openclash.config.proxy_port', 'openclash.config.tproxy_port', 'openclash.config.dns_port',
    'openclash.config.cn_port',
  ],
  passwall: [
    'passwall.@global[0].tcp_node_socks_port', 'passwall.@socks5_proxy[0].local_port',
    'passwall.@http_proxy[0].local_port',
  ],
  shadowsocksr: [
    'shadowsocksr.@global[0].default_node_local_port', 'shadowsocksr.@socks5_proxy[0].local_port',
    'shadowsocksr.@http_proxy[0].local_port',
  ],
};

function configuredPorts(engine) {
  const out = [];
  for (const key of PORT_KEYS[engine] || []) {
    const p = uciPort(key);
    if (p) out.push(p);
  }
  return [...new Set(out)];
}

function autostartServices() {
  const rc = new Set();
  const defer = new Set();
  try {
    for (const name of fs.readdirSync('/etc/rc.d')) {
      const m = /^S\d+(.+)$/.exec(name);
      if (m) rc.add(m[1]);
    }
  } catch {}
  for (const line of readFileSafe('/etc/boot-orchestrator/defer.list').split(/\r?\n/)) {
    const name = line.trim().split(/\s+/)[0];
    if (name && !name.startsWith('#')) defer.add(name);
  }
  return { rc, defer };
}

export function engineConflictAudit({ engines = {}, activeEngine = '', openboxRunning = false } = {}) {
  const conflicts = [];
  const warnings = [];
  const autostart = autostartServices();
  const obPorts = openboxPorts();
  const guardBinOk = fs.existsSync(GUARD_BIN) && (() => {
    try { fs.accessSync(GUARD_BIN, fs.constants.X_OK); return true; } catch { return false; }
  })();

  if (!guardBinOk) warnings.push('缺少 /usr/sbin/openbox-engine-running.sh，其他引擎可能无法阻止与 OpenBox 同时启动');

  if (activeEngine === 'conflict') {
    conflicts.push('检测到多个代理引擎同时运行');
  }

  for (const id of Object.keys(ENGINE_NAMES)) {
    const e = engines[id] || {};
    if (!e.installed) continue;
    const name = ENGINE_NAMES[id];

    if (openboxRunning && e.running) conflicts.push(`${name} 正在与 OpenBox 同时运行`);
    if (openboxRunning && e.enabled) conflicts.push(`${name} 的配置主开关已启用，下次启动会与 OpenBox 抢占数据面`);
    if (openboxRunning && autostart.rc.has(id)) conflicts.push(`${name} 仍在 /etc/rc.d 中保留开机自启`);
    if (openboxRunning && autostart.defer.has(id)) conflicts.push(`${name} 仍在 boot-orchestrator/defer.list 中自动启动`);

    const init = readFileSafe(INIT_SCRIPTS[id]);
    if (!init.includes(GUARD_MARKER)) warnings.push(`${name} 启动脚本缺少 OpenBox 互斥守卫（升级后可能复发）`);
    if (id === 'shadowsocksr' && !readFileSafe(SSR_HOTPLUG).includes(GUARD_MARKER)) {
      warnings.push('ShadowSocksR Plus+ PPPoE 热插拔脚本缺少互斥守卫（会重启 dnsmasq）');
    }
    for (const file of VALIDATION_SCRIPTS[id] || []) {
      if (!readFileSafe(file).includes(GUARD_MARKER)) {
        warnings.push(`${name} 的校验/测试脚本 ${file} 缺少互斥守卫（升级后可能触发 Open-Box 冲突停机）`);
      }
    }

    const ports = configuredPorts(id);
    const overlap = ports.filter((p) => obPorts.includes(p));
    if (overlap.length) {
      warnings.push(`${name} 配置端口 ${overlap.join('、')} 与 OpenBox 监听端口重叠${e.enabled ? '（已启用）' : ''}`);
    }
  }

  // dnsmasq must keep using OpenBox's DNS inbound while OpenBox is the data plane.
  if (openboxRunning) {
    const upstream = readFileSafe('/tmp/etc/dnsmasq.conf.cfg01411c');
    const server = uciGet('dhcp.@dnsmasq[0].server');
    if (server && server !== '127.0.0.1#7853') {
      warnings.push(`dnsmasq 上游为 ${server}，不是 OpenBox DNS（127.0.0.1#7853）`);
    } else if (!server && upstream && !/server=127\.0\.0\.1#7853/.test(upstream)) {
      warnings.push('dnsmasq 当前配置中没有 OpenBox DNS 上游 127.0.0.1#7853');
    }
  }

  return {
    ok: conflicts.length === 0,
    at: new Date().toISOString(),
    activeEngine,
    openboxRunning,
    openboxPorts: obPorts,
    conflicts,
    warnings,
    summary: conflicts.length
      ? `${conflicts.length} 项冲突`
      : (warnings.length ? `${warnings.length} 项提醒` : '未发现代理引擎配置冲突'),
  };
}
