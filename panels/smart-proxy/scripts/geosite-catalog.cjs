'use strict';

// Inventory the open-source Loyalsoldier/v2ray-rules-dat GeoSite database
// shipped with OpenClash.  Parses only tag names/domain counts (no bucket
// index yet) and writes a catalog JSON for the next auto-match phase.

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const FILE = process.argv[2] || '/etc/openclash/GeoSite.dat';
const OUT = process.argv[3] || '/mnt/data/smart-proxy/geosite-catalog.json';
const DB = '/mnt/data/smart-proxy/data.db';

function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    value |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [value, pos];
    shift += 7;
    if (shift > 56) throw new Error('varint too long');
  }
  throw new Error('truncated varint');
}
function skipValue(buf, pos, wire) {
  if (wire === 0) return readVarint(buf, pos)[1];
  if (wire === 1) return pos + 8;
  if (wire === 2) {
    const [len, p] = readVarint(buf, pos);
    return p + len;
  }
  if (wire === 5) return pos + 4;
  throw new Error('unsupported wire type ' + wire);
}
function parseEntry(buf, start, end) {
  let pos = start;
  let tag = '';
  let domains = 0;
  while (pos < end) {
    const [key, p1] = readVarint(buf, pos);
    pos = p1;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      const stop = pos + len;
      if (stop > end) throw new Error('entry field out of range');
      if (field === 1) tag = buf.slice(pos, stop).toString('utf8');
      else if (field === 2) domains += 1;
      pos = stop;
    } else {
      pos = skipValue(buf, pos, wire);
    }
  }
  return { tag, domains };
}
function parseList(buf) {
  let pos = 0;
  const tags = [];
  while (pos < buf.length) {
    const [key, p1] = readVarint(buf, pos);
    pos = p1;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      const stop = pos + len;
      if (stop > buf.length) throw new Error('top-level field out of range');
      if (field === 1) tags.push(parseEntry(buf, pos, stop));
      pos = stop;
    } else {
      pos = skipValue(buf, pos, wire);
    }
  }
  return tags;
}

const buf = fs.readFileSync(FILE);
const tags = parseList(buf).filter((t) => t.tag).map((t) => ({ tag: t.tag.toLowerCase(), domains: t.domains }));
const totalDomains = tags.reduce((n, t) => n + t.domains, 0);
const catalog = {
  source: 'Loyalsoldier/v2ray-rules-dat geosite.dat',
  file: FILE,
  bytes: buf.length,
  generatedAt: new Date().toISOString(),
  tagCount: tags.length,
  domainCount: totalDomains,
  tags,
};
fs.writeFileSync(OUT, JSON.stringify(catalog) + '\n');

let libraryTags = [];
try {
  const db = new DatabaseSync(DB, { readOnly: true });
  libraryTags = db.prepare("SELECT DISTINCT value FROM item_rules WHERE type='geosite' ORDER BY value").all().map((r) => String(r.value).toLowerCase());
  db.close();
} catch {}
const byTag = new Map(tags.map((t) => [t.tag, t.domains]));
const missingLibrary = libraryTags.filter((t) => !byTag.has(t));
const cached = [];
try {
  for (const f of fs.readdirSync('/opt/open-box/data/geo-cache')) {
    const m = /^geosite-(.+)\.srs$/.exec(f);
    if (m) cached.push(m[1]);
  }
} catch {}

const top = [...tags].sort((a, b) => b.domains - a.domains).slice(0, 20);
console.log(JSON.stringify({
  file: FILE,
  bytes: buf.length,
  headerHex: buf.slice(0, 12).toString('hex'),
}));
console.log('tagCount', tags.length, 'domainCount', totalDomains);
console.log('firstTags', tags.slice(0, 20).map((t) => t.tag + ':' + t.domains));
console.log('topTags', top.map((t) => t.tag + ':' + t.domains));
console.log('libraryGeositeTags', libraryTags);
console.log('libraryTagsMissingInCatalog', missingLibrary);
console.log('openboxCachedGeositeTags', cached.length, cached.sort());
console.log('catalogWritten', OUT);
