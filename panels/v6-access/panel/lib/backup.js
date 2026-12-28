'use strict';

const fs = require('fs');
const path = require('path');
const { BASE, run, nowLocal } = require('./common');
const { loadState } = require('./state');
const { applyMappings, ensureProxyContainer } = require('./nginx');
const { reloadFirewall } = require('./firewall');

const BACKUP_DIR = path.join(BASE, 'backups');

const BACKUP_PATHS = [
  'etc/config/firewall',
  'etc/config/tailscale',
  'etc/init.d/v6-panel',
  'etc/dnsmasq.conf',
  'etc/cloudflared/active',
  'etc/cloudflared/hostnames.txt',
  'etc/nexa-signal/cloudflared-ingress-backup.json',
  'etc/crontabs/root',
  'mnt/data/v6-access/panel/state.json',
  'mnt/data/v6-access/nginx.conf',
  'mnt/data/v6-access/conf.d',
  'mnt/data/v6-access/certs',
  'mnt/data/v6-access/cloudflare.env',
  'mnt/data/v6-access/panel-auth.txt',
  'mnt/data/v6-access/acme-config',
  'mnt/data/v6-access/acme-certs'
];

function ensureDir() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(BACKUP_DIR, 0o700); } catch { /* ignore */ }
}

function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeLabel(label) {
  return String(label || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
}

function createBackup(prefix = '') {
  ensureDir();
  const label = safeLabel(prefix);
  const name = `${label ? label + '-' : ''}panel-${timestamp()}.tar.gz`;
  const file = path.join(BACKUP_DIR, name);
  const existing = BACKUP_PATHS.filter(p => fs.existsSync(path.join('/', p)));
  if (!existing.length) return { ok: false, error: '没有可备份的文件' };
  const r = run('/bin/tar', ['-czf', file, '-C', '/', ...existing], 60000);
  if (!r.ok) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    return { ok: false, error: r.err || r.out };
  }
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  const st = fs.statSync(file);
  return { ok: true, name, size: st.size, mtime: st.mtime.toISOString(), paths: existing };
}

const RESTORE_REQUIRED = [
  'etc/config/firewall',
  'mnt/data/v6-access/panel/state.json',
  'mnt/data/v6-access/nginx.conf',
  'mnt/data/v6-access/conf.d'
];
const restorableCache = new Map();

function isRestorable(name, st) {
  const key = `${name}:${st.mtimeMs}:${st.size}`;
  if (restorableCache.has(key)) return restorableCache.get(key);
  const r = run('/bin/tar', ['-tzf', path.join(BACKUP_DIR, name)], 8000);
  const listing = r.ok ? r.out : '';
  const ok = r.ok && RESTORE_REQUIRED.every(p => listing.includes(p));
  restorableCache.set(key, ok);
  return ok;
}

function listBackups() {
  ensureDir();
  return fs.readdirSync(BACKUP_DIR)
    .filter(f => /^[a-zA-Z0-9_.-]+\.tar\.gz$/.test(f))
    .map(f => {
      const st = fs.statSync(path.join(BACKUP_DIR, f));
      return { name: f, size: st.size, mtime: st.mtime.toISOString(), restorable: isRestorable(f, st) };
    })
    .sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
}

function deleteBackup(name) {
  ensureDir();
  if (!/^[a-zA-Z0-9_.-]+\.tar\.gz$/.test(String(name || ''))) {
    return { ok: false, error: '备份文件名不合法' };
  }
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return { ok: false, error: '备份不存在' };
  try {
    fs.unlinkSync(file);
    return { ok: true, name };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function copyTree(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true, preserveTimestamps: true });
}

function syncDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(dest)) {
    fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
  }
  for (const entry of fs.readdirSync(src)) {
    fs.cpSync(path.join(src, entry), path.join(dest, entry), {
      recursive: true, force: true, preserveTimestamps: true
    });
  }
}

async function restoreBackup(name) {
  ensureDir();
  if (!/^[a-zA-Z0-9_.-]+\.tar\.gz$/.test(String(name || ''))) {
    return { ok: false, error: '备份文件名不合法' };
  }
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return { ok: false, error: '备份不存在' };

  const before = createBackup('pre-restore');
  if (!before.ok) return { ok: false, error: `恢复前自动备份失败：${before.error}` };

  const tmp = fs.mkdtempSync('/tmp/v6restore-');
  try {
    const extract = run('/bin/tar', ['-xzf', file, '-C', tmp], 60000);
    if (!extract.ok) return { ok: false, error: `解包失败：${extract.err || extract.out}` };

    const required = [
      'etc/config/firewall',
      'mnt/data/v6-access/panel/state.json',
      'mnt/data/v6-access/nginx.conf',
      'mnt/data/v6-access/conf.d'
    ];
    for (const rel of required) {
      if (!fs.existsSync(path.join(tmp, rel))) {
        return { ok: false, error: `备份缺少必要文件：${rel}` };
      }
    }

    const restoreMap = [
      ['etc/config/firewall', '/etc/config/firewall'],
      ['etc/config/tailscale', '/etc/config/tailscale'],
      ['etc/init.d/v6-panel', '/etc/init.d/v6-panel'],
      ['etc/dnsmasq.conf', '/etc/dnsmasq.conf'],
      ['etc/cloudflared/active', '/etc/cloudflared/active'],
      ['etc/cloudflared/hostnames.txt', '/etc/cloudflared/hostnames.txt'],
      ['etc/nexa-signal/cloudflared-ingress-backup.json', '/etc/nexa-signal/cloudflared-ingress-backup.json'],
      ['etc/crontabs/root', '/etc/crontabs/root'],
      ['mnt/data/v6-access/panel/state.json', '/mnt/data/v6-access/panel/state.json'],
      ['mnt/data/v6-access/nginx.conf', '/mnt/data/v6-access/nginx.conf'],
      ['mnt/data/v6-access/conf.d', '/mnt/data/v6-access/conf.d'],
      ['mnt/data/v6-access/certs', '/mnt/data/v6-access/certs'],
      ['mnt/data/v6-access/cloudflare.env', '/mnt/data/v6-access/cloudflare.env'],
      ['mnt/data/v6-access/panel-auth.txt', '/mnt/data/v6-access/panel-auth.txt'],
      ['mnt/data/v6-access/acme-config', '/mnt/data/v6-access/acme-config'],
      ['mnt/data/v6-access/acme-certs', '/mnt/data/v6-access/acme-certs']
    ];
    for (const [rel, dest] of restoreMap) {
      const src = path.join(tmp, rel);
      if (!fs.existsSync(src)) continue;
      if (fs.statSync(src).isDirectory()) {
        // Keep the destination directory inode: conf.d and certs are bind-mounted
        // into the running nginx container.
        syncDir(src, dest);
      } else {
        try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch { /* ignore */ }
        fs.copyFileSync(src, dest);
        try { fs.chmodSync(dest, fs.statSync(src).mode & 0o777); } catch { /* ignore */ }
      }
    }

    const state = loadState();
    const proxy = ensureProxyContainer();
    const mapping = applyMappings(state);
    const fw = reloadFirewall();
    const cron = run('/etc/init.d/cron', ['reload'], 10000);
    return {
      ok: true,
      backup: name,
      preRestoreBackup: before.name,
      proxy,
      mapping,
      firewall: fw,
      cron,
      state
    };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = { BACKUP_DIR, createBackup, listBackups, restoreBackup, deleteBackup };
