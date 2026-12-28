'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = '/mnt/data/v6-access';
const CHILD_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';

function run(cmd, args = [], timeout = 10000) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: CHILD_PATH }
    });
    return { ok: true, out: (out || '').trim(), err: '', code: 0 };
  } catch (e) {
    return {
      ok: false,
      out: Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8').trim() : String(e.stdout || '').trim(),
      err: Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8').trim() : String(e.stderr || e.message || '').trim(),
      code: e.status || 1
    };
  }
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch { /* ignore */ }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function nowLocal() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function isGlobalIPv6(address) {
  return /^[23][0-9a-f]{3}:/i.test(String(address || ''));
}

module.exports = { BASE, CHILD_PATH, run, readText, readJson, writeAtomic, sleep, nowLocal, isGlobalIPv6 };
