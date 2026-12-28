#!/usr/bin/env node
'use strict';

/*
 * Reapply the two router-only compatibility fixes to a freshly installed
 * (staged) DSH tree:
 *
 *   1. Disable koffi's glibc addon on this musl-only Node installation.  The
 *      package tries linux_arm64 first, which SIGSEGVs under musl without
 *      failing cleanly, so its documented musl fallback is never reached.
 *   2. Reapply the auto-login patch to dsh-host-authentication-token when the
 *      file is exactly the known 0.3.0-rc.2 original.  If upstream changed
 *      the auth code the patch is skipped: the stable external entry
 *      (https://luci.example.com/cgi-bin/dsh) still works independently.
 *
 * Usage: dsh-local-patch.cjs <install-prefix>
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = process.argv[2];
if (!root) {
  console.error('usage: dsh-local-patch.cjs <install-prefix>');
  process.exit(2);
}

const AUTH_ORIGINAL_SHA256 = 'f70255ffe4c006212f6c09f55612dab95043639f13189e1b00ba713479b9b7aa';
const AUTH_PATCHED = '/mnt/apps/dsh/local-patches/dsh-host-authentication-token.index.0.3.0-rc.2.patched.js';
const MODULES = path.join(root, 'lib', 'node_modules');

if (!fs.existsSync(MODULES)) {
  console.error('dsh-local-patch: missing ' + MODULES);
  process.exit(2);
}

function walk(dir, visit) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      walk(p, visit);
    } else if (ent.isFile()) {
      visit(p, ent.name);
    }
  }
}

let koffiRenamed = 0;
let koffiErrors = 0;
let authFound = 0;
let authPatched = 0;
let authAlready = 0;
let authSkipped = 0;

walk(MODULES, (file, name) => {
  if (name === 'koffi.node') {
    const norm = file.split(path.sep).join('/');
    if (norm.includes('/@koromix/koffi-') && norm.includes('/linux_arm64/')) {
      const dest = file + '.glibc-disabled';
      try {
        fs.renameSync(file, dest);
        koffiRenamed += 1;
        console.error('KOFFI_DISABLED=' + dest);
      } catch (e) {
        koffiErrors += 1;
        console.error('KOFFI_DISABLE_FAILED=' + file + ': ' + e.message);
      }
    }
  }

  if (name === 'index.js' && file.endsWith('/dsh-host-authentication-token/lib/index.js')) {
    authFound += 1;
    const data = fs.readFileSync(file, 'utf8');
    if (data.includes('DSHM_AUTO_LOGIN')) {
      authAlready += 1;
      console.error('AUTH_ALREADY_PATCHED=' + file);
      return;
    }
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (sha === AUTH_ORIGINAL_SHA256 && fs.existsSync(AUTH_PATCHED)) {
      try {
        fs.writeFileSync(file, fs.readFileSync(AUTH_PATCHED));
        authPatched += 1;
        console.error('AUTH_PATCHED=' + file);
      } catch (e) {
        authSkipped += 1;
        console.error('AUTH_PATCH_FAILED=' + file + ': ' + e.message);
      }
    } else {
      authSkipped += 1;
      console.error('AUTH_NOT_PATCHED=' + file + ' sha256=' + sha);
    }
  }
});

console.log('PATCH_SUMMARY koffi_disabled=' + koffiRenamed +
  ' koffi_errors=' + koffiErrors +
  ' auth_found=' + authFound +
  ' auth_patched=' + authPatched +
  ' auth_already=' + authAlready +
  ' auth_skipped=' + authSkipped);

if (authPatched > 0) {
  console.log('AUTOLOGIN=applied');
} else if (authAlready > 0) {
  console.log('AUTOLOGIN=already');
} else if (authFound === 0) {
  console.log('AUTOLOGIN=notfound');
} else {
  console.log('AUTOLOGIN=skipped');
}

if (koffiErrors > 0) {
  process.exitCode = 2;
}
