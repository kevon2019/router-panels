#!/usr/bin/env node
'use strict';

/*
 * Helper for /usr/sbin/dsh-auto-update.sh.
 *
 *   field <dot.path>   read JSON on stdin, print the value (empty if absent)
 *   gt <a> <b>         exit 0 when semver a > b, 1 otherwise
 *   satisfies <v> <r>  exit 0 when v satisfies range r, 1 otherwise
 *   node-version       print the Node version without a leading "v"
 *
 * Exit code 2 means a tooling/usage error, never "comparison was false".
 */
const SEMVER_PATH = '/mnt/apps/node24.22.3/lib/node_modules/npm/node_modules/semver';

let semver;
try {
  semver = require(SEMVER_PATH);
} catch (e) {
  console.error('dsh-version-helper: semver unavailable: ' + e.message);
  process.exit(2);
}

const cmd = process.argv[2] || '';

if (cmd === 'gt' || cmd === 'satisfies') {
  const a = process.argv[3];
  const b = process.argv[4];
  if (!a || !b) {
    console.error('usage: dsh-version-helper.cjs ' + cmd + ' <a> <b>');
    process.exit(2);
  }
  let ok;
  try {
    ok = cmd === 'gt' ? semver.gt(a, b) : semver.satisfies(a, b);
  } catch (e) {
    console.error('dsh-version-helper: ' + e.message);
    process.exit(2);
  }
  process.exit(ok ? 0 : 1);
} else if (cmd === 'node-version') {
  process.stdout.write(process.version.replace(/^v/, ''));
} else if (cmd === 'field') {
  const keyPath = process.argv[3] || '';
  let s = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { s += d; });
  process.stdin.on('end', () => {
    let doc;
    try {
      doc = JSON.parse(s);
    } catch (e) {
      console.error('dsh-version-helper: invalid JSON: ' + e.message);
      process.exitCode = 2;
      return;
    }
    let v = doc;
    for (const k of keyPath.split('.')) {
      if (v !== null && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, k)) {
        v = v[k];
      } else {
        v = undefined;
        break;
      }
    }
    if (v !== undefined && v !== null) {
      process.stdout.write(typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
  });
} else {
  console.error('usage: dsh-version-helper.cjs field <path> | gt <a> <b> | satisfies <version> <range> | node-version');
  process.exit(2);
}
