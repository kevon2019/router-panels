'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { BASE, CHILD_PATH, run, readText, nowLocal, sleep } = require('./common');

const GUARD = '/usr/bin/istore-health-guard.sh';
const STATUS_FILE = '/root/boot-logs/istore-health-status.txt';
const HTTP_STATUS_FILE = '/root/boot-logs/istore-health-http-status.txt';
const LOG_FILE = '/root/boot-logs/istore-health.log';
const META_DIR = '/usr/lib/opkg/meta';
const APP_LIST = '/etc/istore/app.list';
const ISTORE_BACKUP_SCRIPT = '/usr/libexec/istore/backup';
const BACKUP_DIR = path.join(BASE, 'istore-backups');
const BACKUP_NAME_RE = /^[A-Za-z0-9_.-]+\.tar\.gz$/;
const CONFIG_DIR = '/etc/config';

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

function int(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function parseKv(file) {
  const out = {};
  for (const line of readText(file).split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function splitFailures(v) {
  return String(v || '').trim().split(/\s+/).filter(Boolean);
}

function getGuardStatus() {
  const s = parseKv(STATUS_FILE);
  const h = parseKv(HTTP_STATUS_FILE);
  return {
    static: {
      time: s.last_static_check || '',
      total: int(s.static_total),
      failed: int(s.static_failed),
      noEntryOrExternal: int(s.static_no_entry_or_external),
      failures: splitFailures(s.static_failures)
    },
    http: {
      time: h.last_http_check || '',
      total: int(h.http_total),
      failed: int(h.http_failed),
      noEntry: int(h.http_no_entry),
      aborted: int(h.http_aborted),
      filemanager: h.http_filemanager || '',
      filemanagerDetail: h.http_filemanager_detail || '',
      failures: splitFailures(h.http_failures)
    }
  };
}

function countMetaApps() {
  try {
    return fs.readdirSync(META_DIR).filter(f => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

function countAppList() {
  return readText(APP_LIST).split(/\r?\n/).filter(l => l.trim()).length;
}

function listAppList() {
  return readText(APP_LIST).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
}

const restorableCache = new Map();

function isRestorable(name, st) {
  const key = `${name}:${st.mtimeMs}:${st.size}`;
  if (restorableCache.has(key)) return restorableCache.get(key);
  const r = run('/bin/tar', ['-tzf', path.join(BACKUP_DIR, name)], 5000);
  const listing = r.ok ? r.out.replace(/^\.\//gm, '') : '';
  const ok = r.ok &&
    listing.includes('manifest.json') &&
    (listing.includes('etc/istore') || listing.includes('etc/config/istore') || listing.includes('usr/lib/opkg/meta'));
  restorableCache.set(key, ok);
  return ok;
}

function listBackups() {
  ensureDir();
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter(f => BACKUP_NAME_RE.test(f))
      .map(f => {
        const st = fs.statSync(path.join(BACKUP_DIR, f));
        return {
          name: f,
          size: st.size,
          mtime: st.mtime.toISOString(),
          restorable: isRestorable(f, st)
        };
      })
      .sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
  } catch {
    return [];
  }
}

function getIstoreStatus() {
  return {
    available: fs.existsSync(GUARD),
    appCount: countMetaApps(),
    appListEntries: countAppList(),
    ...getGuardStatus(),
    backups: listBackups()
  };
}

function runAsync(cmd, args, timeout) {
  return new Promise(resolve => {
    execFile(cmd, args || [], {
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: CHILD_PATH }
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({
        ok: !err,
        out: String(stdout || '').trim(),
        err: String(stderr || (err && err.message) || '').trim(),
        code
      });
    });
  });
}

function readNewLog(startTime) {
  const lines = readText(LOG_FILE).split(/\r?\n/).filter(Boolean);
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\[([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2})\]/);
    if (m && m[1] >= startTime) out.push(line);
  }
  return out.slice(-80);
}

async function checkIstore() {
  const before = getGuardStatus().static.time;
  let r = await runAsync(GUARD, ['check'], 60000);
  let status = getIstoreStatus();
  if (r.ok && status.static.time === before) {
    // The guard may have been waiting on its lock; try once more.
    await sleep(1500);
    r = await runAsync(GUARD, ['check'], 60000);
    status = getIstoreStatus();
  }
  const failed = status.static.failed;
  return {
    ok: r.ok && failed === 0,
    ran: r.ok,
    message: r.ok
      ? (failed === 0 ? '静态检测通过' : `静态检测发现 ${failed} 个问题`)
      : (r.err || '检测失败'),
    output: `${r.out}\n${r.err}`.trim(),
    istore: status
  };
}

async function verifyIstore() {
  const before = getGuardStatus().http.time;
  const r = await runAsync(GUARD, ['verify'], 120000);
  const status = getIstoreStatus();
  const ran = status.http.time !== before;
  let ok = null;
  let message;
  if (!ran) {
    message = '未找到可用的 LuCI 登录会话，已跳过页面级检测（静态检测仍可使用）';
  } else {
    const fm = status.http.filemanager;
    ok = status.http.failed === 0 && fm !== 'FAIL';
    message = ok
      ? '页面级检测通过'
      : `页面级检测发现 ${status.http.failed} 个失败${fm === 'FAIL' ? '，文件管理检查失败' : ''}`;
  }
  return {
    ok,
    ran,
    message,
    output: `${r.out}\n${r.err}`.trim(),
    istore: status
  };
}

async function repairIstore() {
  const start = nowLocal();
  let r = await runAsync(GUARD, ['repair'], 240000);
  let c = await runAsync(GUARD, ['check'], 60000);
  let status = getIstoreStatus();
  let actions = readNewLog(start).filter(l => /\] (FIX|FAIL|WARN)/.test(l));
  if (status.static.failed > 0 && actions.length === 0) {
    // Possible guard-lock collision: retry once.
    await sleep(1500);
    r = await runAsync(GUARD, ['repair'], 240000);
    c = await runAsync(GUARD, ['check'], 60000);
    status = getIstoreStatus();
    actions = readNewLog(start).filter(l => /\] (FIX|FAIL|WARN)/.test(l));
  }
  return {
    ok: c.ok && status.static.failed === 0,
    ran: r.ok,
    message: status.static.failed === 0
      ? '修复完成，静态检测通过'
      : `修复完成，仍有 ${status.static.failed} 个问题`,
    actions,
    output: `${r.out}\n${r.err}\n${c.out}\n${c.err}`.trim(),
    istore: status
  };
}

function addConfigFile(set, absPath) {
  try {
    if (absPath.startsWith(`${CONFIG_DIR}/`) && fs.statSync(absPath).isFile()) set.add(absPath);
  } catch {
    /* ignore */
  }
}

function collectConfigFiles() {
  const files = new Set();
  const packages = new Set();
  let metaNames = [];
  try {
    metaNames = fs.readdirSync(META_DIR).filter(f => f.endsWith('.json'));
  } catch {
    metaNames = [];
  }

  for (const f of metaNames) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(META_DIR, f), 'utf8'));
      for (const dep of (meta.depends || [])) packages.add(String(dep));
    } catch {
      /* ignore a broken meta file; the guard will report it */
    }
  }

  for (const pkg of packages) {
    const listFile = `/usr/lib/opkg/info/${pkg}.list`;
    try {
      for (const line of fs.readFileSync(listFile, 'utf8').split(/\r?\n/)) {
        if (line.startsWith(`${CONFIG_DIR}/`)) addConfigFile(files, line);
      }
    } catch {
      /* package may not be installed */
    }
    for (const prefix of ['luci-app-', 'app-meta-']) {
      if (pkg.startsWith(prefix)) {
        addConfigFile(files, `${CONFIG_DIR}/${pkg.slice(prefix.length)}`);
      }
    }
  }

  // Live configs corresponding to shipped *.default files, and all iStore / config files.
  for (const file of Array.from(files)) {
    if (file.endsWith('.default')) addConfigFile(files, file.slice(0, -'.default'.length));
  }
  try {
    for (const f of fs.readdirSync(CONFIG_DIR)) {
      if (f === 'istore' || f.startsWith('istore.')) addConfigFile(files, `${CONFIG_DIR}/${f}`);
    }
  } catch {
    /* ignore */
  }
  addConfigFile(files, `${CONFIG_DIR}/istore`);
  return Array.from(files).sort();
}

function refreshAppListIfEmpty() {
  if (countAppList() > 0) return;
  if (!fs.existsSync(ISTORE_BACKUP_SCRIPT)) return;
  run(ISTORE_BACKUP_SCRIPT, ['backup'], 20000);
}

function copyInto(staging, absPath, files) {
  if (!fs.existsSync(absPath)) return;
  const rel = absPath.replace(/^\/+/, '');
  const dest = path.join(staging, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(absPath, dest, { recursive: true, force: true, preserveTimestamps: true });
  files.push(rel);
}

function createBackup(label = '') {
  ensureDir();
  refreshAppListIfEmpty();
  const key = safeLabel(label);
  let name = `${key ? key + '-' : ''}istore-${timestamp()}.tar.gz`;
  let file = path.join(BACKUP_DIR, name);
  if (fs.existsSync(file)) {
    name = `${key ? key + '-' : ''}istore-${timestamp()}-${process.pid}.tar.gz`;
    file = path.join(BACKUP_DIR, name);
  }

  const staging = fs.mkdtempSync('/tmp/istore-backup-');
  try {
    const files = [];
    copyInto(staging, '/etc/istore', files);
    copyInto(staging, META_DIR, files);
    const configs = collectConfigFiles();
    for (const cfg of configs) copyInto(staging, cfg, files);

    const manifest = {
      version: 1,
      kind: 'istore',
      createdAt: new Date().toISOString(),
      hostname: os.hostname(),
      appCount: countMetaApps(),
      appList: listAppList(),
      files
    };
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const r = run('/bin/tar', ['-czf', file, '-C', staging, '.'], 60000);
    if (!r.ok) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return { ok: false, error: r.err || r.out || 'tar 失败' };
    }
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    const st = fs.statSync(file);
    return {
      ok: true,
      name,
      size: st.size,
      mtime: st.mtime.toISOString(),
      files: files.length,
      appCount: manifest.appCount,
      appListEntries: manifest.appList.length
    };
  } catch (e) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    return { ok: false, error: e.message || String(e) };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function deleteBackup(name) {
  ensureDir();
  if (!/^[A-Za-z0-9_.-]+\.tar\.gz$/.test(String(name || ''))) {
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

function installedAppMetaNames() {
  const names = new Set();
  for (const stanza of readText('/usr/lib/opkg/status').split(/\n\n+/)) {
    const pkg = (stanza.match(/^Package: (.+)$/m) || [])[1];
    const status = (stanza.match(/^Status: (.+)$/m) || [])[1] || '';
    if (pkg && pkg.startsWith('app-meta-') && /installed\s*$/.test(status)) {
      names.add(pkg.slice('app-meta-'.length));
    }
  }
  return names;
}

function restoreBackup(name) {
  ensureDir();
  if (!/^[A-Za-z0-9_.-]+\.tar\.gz$/.test(String(name || ''))) {
    return { ok: false, error: '备份文件名不合法' };
  }
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) return { ok: false, error: '备份不存在' };

  const before = createBackup('pre-restore');
  if (!before.ok) return { ok: false, error: `恢复前自动备份失败：${before.error}` };

  const tmp = fs.mkdtempSync('/tmp/istore-restore-');
  try {
    const extract = run('/bin/tar', ['-xzf', file, '-C', tmp], 60000);
    if (!extract.ok) return { ok: false, error: `解包失败：${extract.err || extract.out}` };

    const manifestFile = path.join(tmp, 'manifest.json');
    if (!fs.existsSync(manifestFile)) return { ok: false, error: '备份缺少 manifest.json，不是 iStore 备份' };
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch {
      return { ok: false, error: 'manifest.json 无法解析' };
    }
    if (manifest.kind !== 'istore') return { ok: false, error: '备份类型不是 iStore' };

    let restored = 0;

    const restoreTree = (src, dest) => {
      if (!fs.existsSync(src)) return;
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(src, dest, { recursive: true, force: true, preserveTimestamps: true });
      restored += 1;
    };

    // iStore state (app.list, uci-defaults backups)
    restoreTree(path.join(tmp, 'etc/istore'), '/etc/istore');

    // iStore app configs (only files present in the backup; keep newer app configs)
    const cfgDir = path.join(tmp, 'etc/config');
    if (fs.existsSync(cfgDir)) {
      for (const f of fs.readdirSync(cfgDir)) {
        const src = path.join(cfgDir, f);
        if (!fs.statSync(src).isFile()) continue;
        const destDir = '/etc/config';
        fs.mkdirSync(destDir, { recursive: true });
        fs.copyFileSync(src, path.join(destDir, f));
        try { fs.chmodSync(path.join(destDir, f), fs.statSync(src).mode & 0o777); } catch { /* ignore */ }
        restored += 1;
      }
    }

    // iStore app metadata. Merge so apps installed after the backup stay visible;
    // do not resurrect metadata for apps that were uninstalled after the backup
    // (their installation files are not part of this backup).
    const metaSrc = path.join(tmp, 'usr/lib/opkg/meta');
    if (fs.existsSync(metaSrc)) {
      fs.mkdirSync(META_DIR, { recursive: true });
      const installedApps = installedAppMetaNames();
      for (const f of fs.readdirSync(metaSrc)) {
        const src = path.join(metaSrc, f);
        if (!fs.statSync(src).isFile()) continue;
        if (!f.endsWith('.json')) continue;
        const app = f.slice(0, -5);
        if (!installedApps.has(app) && !fs.existsSync(path.join(META_DIR, f))) continue;
        fs.copyFileSync(src, path.join(META_DIR, f));
        try { fs.chmodSync(path.join(META_DIR, f), fs.statSync(src).mode & 0o777); } catch { /* ignore */ }
        restored += 1;
      }
    }

    // Make LuCI / iStore rebuild their caches.
    run('/bin/sh', ['-c', 'rm -f /tmp/cache/istore/installed.json /tmp/luci-indexcache*.json'], 10000);
    return { ok: true, backup: name, preRestoreBackup: before.name, restored, manifest };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = {
  BACKUP_DIR,
  getIstoreStatus,
  checkIstore,
  verifyIstore,
  repairIstore,
  createBackup,
  listBackups,
  deleteBackup,
  restoreBackup
};
