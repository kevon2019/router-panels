import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT = process.env.SPLM_ROOT || '/mnt/data/smart-proxy';
export const DB_PATH = process.env.SPLM_DB || path.join(ROOT, 'data.db');

let _db = null;

export function db() {
  if (_db) return _db;
  fs.mkdirSync(ROOT, { recursive: true });
  _db = new DatabaseSync(DB_PATH);
  _db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT DEFAULT '',
      color TEXT DEFAULT '',
      description TEXT DEFAULT '',
      sort INTEGER DEFAULT 0,
      parent_id TEXT DEFAULT '',
      virtual_kind TEXT DEFAULT '',
      target_mode TEXT DEFAULT '',
      target_value TEXT DEFAULT '',
      target_subscription TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      category_id TEXT DEFAULT '',
      name TEXT NOT NULL,
      kind TEXT DEFAULT 'app',
      icon TEXT DEFAULT '',
      description TEXT DEFAULT '',
      priority INTEGER DEFAULT 100,
      enabled INTEGER DEFAULT 1,
      favorite INTEGER DEFAULT 0,
      force_global INTEGER DEFAULT 0,
      target_mode TEXT DEFAULT 'group',
      target_value TEXT DEFAULT '',
      target_scope TEXT DEFAULT '',
      target_subscription TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS item_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL,
      type TEXT NOT NULL,
      value TEXT NOT NULL,
      position INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS device_policies (
      device_key TEXT PRIMARY KEY,
      name TEXT DEFAULT '',
      match_type TEXT DEFAULT 'mac',
      sources TEXT DEFAULT '[]',
      macs TEXT DEFAULT '[]',
      mode TEXT DEFAULT 'follow',
      outbound TEXT DEFAULT '',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS device_labels (
      device_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS device_item_policies (
      device_key TEXT NOT NULL,
      item_id TEXT NOT NULL,
      device_name TEXT DEFAULT '',
      sources TEXT DEFAULT '[]',
      macs TEXT DEFAULT '[]',
      target_mode TEXT DEFAULT 'policy',
      target_value TEXT DEFAULT '',
      target_subscription TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (device_key, item_id)
    );
    CREATE TABLE IF NOT EXISTS device_group_policies (
      device_key TEXT NOT NULL,
      category_id TEXT NOT NULL,
      device_name TEXT DEFAULT '',
      sources TEXT DEFAULT '[]',
      macs TEXT DEFAULT '[]',
      target_mode TEXT DEFAULT 'policy',
      target_value TEXT DEFAULT '',
      target_subscription TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (device_key, category_id)
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT DEFAULT CURRENT_TIMESTAMP,
      action TEXT NOT NULL,
      detail TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT DEFAULT CURRENT_TIMESTAMP,
      reason TEXT DEFAULT '',
      profile_json TEXT,
      groups_json TEXT,
      custom_json TEXT,
      client_routes_json TEXT,
      state_json TEXT,
      config_json TEXT,
      good_json TEXT,
      overlay_json TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS connection_sessions (
      conn_id TEXT PRIMARY KEY,
      start_at TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      closed_at TEXT,
      device_key TEXT DEFAULT '',
      device_name TEXT DEFAULT '',
      source_ip TEXT DEFAULT '',
      source_port TEXT DEFAULT '',
      host TEXT DEFAULT '',
      destination_ip TEXT DEFAULT '',
      destination_port TEXT DEFAULT '',
      fake_ip TEXT DEFAULT '',
      network TEXT DEFAULT '',
      inbound_type TEXT DEFAULT '',
      chains_json TEXT DEFAULT '[]',
      rule TEXT DEFAULT '',
      upload INTEGER DEFAULT 0,
      download INTEGER DEFAULT 0,
      sample_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_start ON connection_sessions(start_at);
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_last_seen ON connection_sessions(last_seen_at);
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_source ON connection_sessions(source_ip);
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_host ON connection_sessions(host);
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_device_last ON connection_sessions(device_key,last_seen_at);
    CREATE INDEX IF NOT EXISTS idx_item_rules_item ON item_rules(item_id);
  `);
  // Snapshot columns added after the first release of this service.
  for (const [col, def] of [
    ['config_json', 'TEXT'], ['good_json', 'TEXT'], ['overlay_json', 'TEXT'],
  ]) {
    try { _db.exec(`ALTER TABLE snapshots ADD COLUMN ${col} ${def}`); } catch {}
  }
  // One level of nested categories (e.g. 国内服务 -> 国内-购物).
  try { _db.exec("ALTER TABLE categories ADD COLUMN parent_id TEXT DEFAULT ''"); } catch {}
  // Virtual categories are filter views (e.g. the "本人常用" favorite marker).
  try { _db.exec("ALTER TABLE categories ADD COLUMN virtual_kind TEXT DEFAULT ''"); } catch {}
  // Optional per-category default target; empty target_mode means "inherit parent".
  try { _db.exec("ALTER TABLE categories ADD COLUMN target_mode TEXT DEFAULT ''"); } catch {}
  try { _db.exec("ALTER TABLE categories ADD COLUMN target_value TEXT DEFAULT ''"); } catch {}
  try { _db.exec("ALTER TABLE categories ADD COLUMN target_subscription TEXT DEFAULT ''"); } catch {}
  // Additional "本人常用" marker; items still keep their semantic category.
  try { _db.exec("ALTER TABLE items ADD COLUMN favorite INTEGER DEFAULT 0"); } catch {}
  // Force this item's target across all devices, ahead of per-device policies.
  try { _db.exec("ALTER TABLE items ADD COLUMN force_global INTEGER DEFAULT 0"); } catch {}
  seed();
  return _db;
}

export function getSetting(key, fallback = null) {
  const row = db().prepare('SELECT value FROM settings WHERE key=?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db().prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix = 'sp') {
  return `${prefix}-${crypto.randomBytes(5).toString('hex')}`;
}

export function hashId(value, len = 12) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, len);
}

export function audit(action, detail = '') {
  try {
    db().prepare('INSERT INTO audit(action,detail,at) VALUES(?,?,?)').run(action, String(detail), nowIso());
    // keep the audit table bounded
    db().exec("DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT 800)");
  } catch (e) {
    console.error('[audit]', e.message);
  }
}

export function listAudit(limit = 80) {
  return db().prepare('SELECT id,at,action,detail FROM audit ORDER BY id DESC LIMIT ?').all(limit);
}

export function listCategories() {
  return db().prepare('SELECT * FROM categories ORDER BY sort, name').all();
}

export function saveCategory(c) {
  const id = c.id || newId('cat');
  const targetMode = String(c.target_mode || '').trim();
  db().prepare(`INSERT INTO categories(id,name,icon,color,description,sort,parent_id,virtual_kind,target_mode,target_value,target_subscription) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,icon=excluded.icon,color=excluded.color,
      description=excluded.description,sort=excluded.sort,parent_id=excluded.parent_id,
      virtual_kind=excluded.virtual_kind,target_mode=excluded.target_mode,
      target_value=excluded.target_value,target_subscription=excluded.target_subscription`)
    .run(id, c.name || id, c.icon || '', c.color || '', c.description || '', Number(c.sort) || 0,
      String(c.parent_id || '').trim(), String(c.virtual_kind || '').trim(),
      targetMode, targetMode ? String(c.target_value || '').trim() : '',
      targetMode ? String(c.target_subscription || '').trim() : '');
  return getCategory(id);
}

export function getCategory(id) {
  return db().prepare('SELECT * FROM categories WHERE id=?').get(id) || null;
}

export function deleteCategory(id, moveTo = '') {
  const cat = getCategory(id);
  if (!cat) return { deleted: false, moved: 0, promoted: 0 };
  const target = String(moveTo || '').trim();
  let moved = 0;
  let promoted = 0;
  db().exec('BEGIN IMMEDIATE');
  try {
    moved = Number(db().prepare('UPDATE items SET category_id=?, updated_at=? WHERE category_id=?')
      .run(target, nowIso(), id).changes || 0);
    // App-group exceptions targeting this category are no longer resolvable.
    db().prepare('DELETE FROM device_group_policies WHERE category_id=?').run(id);
    // Promote children to the deleted category's parent instead of orphaning them.
    promoted = Number(db().prepare('UPDATE categories SET parent_id=? WHERE parent_id=?')
      .run(cat.parent_id || '', id).changes || 0);
    db().prepare('DELETE FROM categories WHERE id=?').run(id);
    db().exec('COMMIT');
  } catch (e) {
    try { db().exec('ROLLBACK'); } catch {}
    throw e;
  }
  return { deleted: true, moved, promoted };
}

export function moveItemsToCategory(ids, categoryId) {
  const unique = [...new Set((Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];
  if (!unique.length) return 0;
  const target = String(categoryId || '').trim();
  let moved = 0;
  db().exec('BEGIN IMMEDIATE');
  try {
    const stmt = db().prepare('UPDATE items SET category_id=?, updated_at=? WHERE id=? AND (category_id IS NULL OR category_id <> ?)');
    const now = nowIso();
    for (const id of unique) {
      moved += Number(stmt.run(target, now, id, target).changes || 0);
    }
    db().exec('COMMIT');
  } catch (e) {
    try { db().exec('ROLLBACK'); } catch {}
    throw e;
  }
  return moved;
}

export function getItem(id) {
  const item = db().prepare('SELECT * FROM items WHERE id=?').get(id);
  if (!item) return null;
  item.rules = db().prepare('SELECT id,type,value,position FROM item_rules WHERE item_id=? ORDER BY position,id').all(id);
  return item;
}

export function listItems() {
  // Effective precedence, high to low:
  //   force_global (0) > explicit app (1) > app-library group/aggregate (2)
  //   > auto-collect (3).  Inside a tier, lower priority matches first.
  const items = db().prepare(`SELECT * FROM items ORDER BY
    CASE WHEN force_global = 1 THEN 0
         WHEN kind = 'ranking' THEN 2
         WHEN kind = 'auto-collect' THEN 3
         ELSE 1 END,
    priority, name`).all();
  const rules = db().prepare('SELECT id,item_id,type,value,position FROM item_rules ORDER BY position,id').all();
  const by = new Map();
  for (const r of rules) {
    if (!by.has(r.item_id)) by.set(r.item_id, []);
    by.get(r.item_id).push({ id: r.id, type: r.type, value: r.value, position: r.position });
  }
  for (const it of items) it.rules = by.get(it.id) || [];
  return items;
}

export function saveItem(input) {
  const id = input.id || newId('app');
  const enabled = input.enabled === false || input.enabled === 0 ? 0 : 1;
  const favorite = input.favorite === true || input.favorite === 1 || input.favorite === '1' ? 1 : 0;
  const forceGlobal = input.force_global === true || input.force_global === 1 || input.force_global === '1' ? 1 : 0;
  db().prepare(`INSERT INTO items(id,category_id,name,kind,icon,description,priority,enabled,favorite,force_global,target_mode,target_value,target_scope,target_subscription,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET category_id=excluded.category_id,name=excluded.name,kind=excluded.kind,
      icon=excluded.icon,description=excluded.description,priority=excluded.priority,enabled=excluded.enabled,
      favorite=excluded.favorite,force_global=excluded.force_global,
      target_mode=excluded.target_mode,target_value=excluded.target_value,target_scope=excluded.target_scope,
      target_subscription=excluded.target_subscription,updated_at=excluded.updated_at`)
    .run(id, input.category_id || '', String(input.name || '').trim() || id, input.kind || 'app', input.icon || '',
      input.description || '', Number.isFinite(Number(input.priority)) ? Number(input.priority) : 100, enabled,
      favorite, forceGlobal, input.target_mode || 'group', input.target_value || '', input.target_scope || '',
      input.target_subscription || '', nowIso());
  // rules are replaced as a set
  db().prepare('DELETE FROM item_rules WHERE item_id=?').run(id);
  const seen = new Set();
  let pos = 0;
  for (const r of Array.isArray(input.rules) ? input.rules : []) {
    const type = String(r.type || '').trim();
    const value = String(r.value || '').trim();
    if (!type || !value) continue;
    const key = type + '\u0000' + value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    db().prepare('INSERT INTO item_rules(item_id,type,value,position) VALUES(?,?,?,?)').run(id, type, value, pos++);
  }
  return getItem(id);
}

export function deleteItem(id) {
  db().prepare('DELETE FROM item_rules WHERE item_id=?').run(id);
  db().prepare('DELETE FROM device_item_policies WHERE item_id=?').run(id);
  db().prepare('DELETE FROM items WHERE id=?').run(id);
}

export function listDevicePolicies() {
  return db().prepare('SELECT * FROM device_policies ORDER BY device_key').all().map((r) => ({
    ...r,
    sources: safeJson(r.sources, []),
    macs: safeJson(r.macs, []),
  }));
}

export function listDeviceLabels() {
  return db().prepare('SELECT device_key,name,updated_at FROM device_labels ORDER BY device_key').all();
}

export function saveDeviceLabel(deviceKey, name) {
  const key = String(deviceKey || '').trim();
  if (!key) throw new Error('缺少设备标识');
  const value = String(name || '').trim().slice(0, 80);
  if (!value) {
    db().prepare('DELETE FROM device_labels WHERE device_key=?').run(key);
    return null;
  }
  db().prepare(`INSERT INTO device_labels(device_key,name,updated_at) VALUES(?,?,?)
    ON CONFLICT(device_key) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at`)
    .run(key, value, nowIso());
  return { device_key: key, name: value };
}

export function getDevicePolicy(key) {
  return listDevicePolicies().find((x) => x.device_key === key) || null;
}

export function saveDevicePolicy(input) {
  const key = input.device_key;
  if (!key) throw new Error('device_key required');
  db().prepare(`INSERT INTO device_policies(device_key,name,match_type,sources,macs,mode,outbound,updated_at)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(device_key) DO UPDATE SET name=excluded.name,match_type=excluded.match_type,
      sources=excluded.sources,macs=excluded.macs,mode=excluded.mode,outbound=excluded.outbound,updated_at=excluded.updated_at`)
    .run(key, input.name || '', input.match_type || 'mac', JSON.stringify(input.sources || []),
      JSON.stringify(input.macs || []), input.mode || 'follow', input.outbound || '', nowIso());
  return getDevicePolicy(key);
}

export function deleteDevicePolicy(key) {
  // A device policy row also marks the device as managed. Removing it removes
  // the whole three-layer policy: base + app-group + app-item exceptions.
  db().prepare('DELETE FROM device_group_policies WHERE device_key=?').run(key);
  db().prepare('DELETE FROM device_item_policies WHERE device_key=?').run(key);
  db().prepare('DELETE FROM device_policies WHERE device_key=?').run(key);
}

export function listDeviceItemPolicies() {
  return db().prepare('SELECT * FROM device_item_policies ORDER BY device_key, item_id').all().map((r) => ({
    ...r,
    sources: safeJson(r.sources, []),
    macs: safeJson(r.macs, []),
  }));
}

export function getDeviceItemPolicy(deviceKey, itemId) {
  return listDeviceItemPolicies().find((x) => x.device_key === deviceKey && x.item_id === itemId) || null;
}

export function saveDeviceItemPolicy(input) {
  if (!input.device_key || !input.item_id) throw new Error('device_key and item_id required');
  db().prepare(`INSERT INTO device_item_policies(device_key,item_id,device_name,sources,macs,target_mode,target_value,target_subscription,enabled,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(device_key,item_id) DO UPDATE SET device_name=excluded.device_name,
      sources=excluded.sources,macs=excluded.macs,target_mode=excluded.target_mode,
      target_value=excluded.target_value,target_subscription=excluded.target_subscription,
      enabled=excluded.enabled,updated_at=excluded.updated_at`)
    .run(input.device_key, input.item_id, input.device_name || '', JSON.stringify(input.sources || []),
      JSON.stringify(input.macs || []), input.target_mode || 'policy', input.target_value || '',
      input.target_subscription || '', input.enabled === false || input.enabled === 0 ? 0 : 1, nowIso());
  return getDeviceItemPolicy(input.device_key, input.item_id);
}

export function deleteDeviceItemPolicy(deviceKey, itemId) {
  db().prepare('DELETE FROM device_item_policies WHERE device_key=? AND item_id=?').run(deviceKey, itemId);
}

export function listDeviceGroupPolicies() {
  return db().prepare('SELECT * FROM device_group_policies ORDER BY device_key, category_id').all().map((r) => ({
    ...r,
    sources: safeJson(r.sources, []),
    macs: safeJson(r.macs, []),
  }));
}

export function getDeviceGroupPolicy(deviceKey, categoryId) {
  return listDeviceGroupPolicies().find((x) => x.device_key === deviceKey && x.category_id === categoryId) || null;
}

export function saveDeviceGroupPolicy(input) {
  if (!input.device_key || !input.category_id) throw new Error('device_key and category_id required');
  db().prepare(`INSERT INTO device_group_policies(device_key,category_id,device_name,sources,macs,target_mode,target_value,target_subscription,enabled,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(device_key,category_id) DO UPDATE SET device_name=excluded.device_name,
      sources=excluded.sources,macs=excluded.macs,target_mode=excluded.target_mode,
      target_value=excluded.target_value,target_subscription=excluded.target_subscription,
      enabled=excluded.enabled,updated_at=excluded.updated_at`)
    .run(input.device_key, input.category_id, input.device_name || '', JSON.stringify(input.sources || []),
      JSON.stringify(input.macs || []), input.target_mode || 'policy', input.target_value || '',
      input.target_subscription || '', input.enabled === false || input.enabled === 0 ? 0 : 1, nowIso());
  return getDeviceGroupPolicy(input.device_key, input.category_id);
}

export function deleteDeviceGroupPolicy(deviceKey, categoryId) {
  db().prepare('DELETE FROM device_group_policies WHERE device_key=? AND category_id=?').run(deviceKey, categoryId);
}

export function saveSnapshot(snap) {
  const r = db().prepare(`INSERT INTO snapshots(at,reason,profile_json,groups_json,custom_json,client_routes_json,state_json,config_json,good_json,overlay_json)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(nowIso(), snap.reason || '', JSON.stringify(snap.profile ?? null),
    JSON.stringify(snap.groups ?? null), JSON.stringify(snap.custom ?? null),
    JSON.stringify(snap.clientRoutes ?? null), JSON.stringify(snap.state ?? null),
    JSON.stringify(snap.config ?? null), JSON.stringify(snap.good ?? null),
    JSON.stringify(snap.overlay ?? null));
  return Number(r.lastInsertRowid);
}

export function getSnapshot(id) {
  const row = db().prepare('SELECT * FROM snapshots WHERE id=?').get(id);
  if (!row) return null;
  return {
    ...row,
    profile: safeJson(row.profile_json, null),
    groups: safeJson(row.groups_json, null),
    custom: safeJson(row.custom_json, null),
    clientRoutes: safeJson(row.client_routes_json, null),
    state: safeJson(row.state_json, null),
    config: safeJson(row.config_json, null),
    good: safeJson(row.good_json, null),
    overlay: safeJson(row.overlay_json, null),
  };
}

export function latestSnapshots(limit = 15) {
  return db().prepare(`SELECT id,at,reason,(config_json IS NOT NULL) AS has_config FROM snapshots ORDER BY id DESC LIMIT ?`).all(limit);
}

function safeJson(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

// ---------------------------------------------------------------------------
// Seed: a curated "application / service / site" library.
// Rules use the type names OpenBox custom routing accepts.
// Targets mirror the current OpenBox policy defaults so that enabling the
// seed does not silently change behaviour.
// ---------------------------------------------------------------------------

export const RULE_TYPES = ['domain', 'domainSuffix', 'domainKeyword', 'ipCidr', 'port', 'geosite', 'geoip', 'ruleset', 'ruleUrl'];

const D = (v) => ({ type: 'domainSuffix', value: v });
const E = (v) => ({ type: 'domain', value: v });
const K = (v) => ({ type: 'domainKeyword', value: v });
const G = (v) => ({ type: 'geosite', value: v });
const IP = (v) => ({ type: 'ipCidr', value: v });
const P = (v) => ({ type: 'port', value: v });

export const SEED_CATEGORIES = [
  { id: 'ai', name: 'AI 服务', icon: '🤖', color: '#7c5cff', sort: 10 },
  { id: 'video', name: '影视流媒体', icon: '🎬', color: '#ff5c7a', sort: 20 },
  { id: 'social', name: '社交', icon: '💬', color: '#2fa8ff', sort: 30 },
  { id: 'games', name: '游戏', icon: '🎮', color: '#ffb020', sort: 40 },
  { id: 'dev', name: '开发工具', icon: '🛠️', color: '#34c759', sort: 50 },
  { id: 'shopping', name: '购物', icon: '🛒', color: '#ff8a3d', sort: 60 },
  { id: 'cn', name: '国内服务', icon: '🇨🇳', color: '#e64545', sort: 70 },
  { id: 'speed', name: '测速', icon: '⚡', color: '#00b8a9', sort: 80 },
];

// target presets
const T_AUTO = (v) => ({ target_mode: 'group', target_value: v });
const T_DOMESTIC = () => ({ target_mode: 'policy', target_value: '国内' });
const T_DEFAULT = () => T_AUTO('默认-自动');
const T_AI = () => T_AUTO('AI-自动');
const T_VIDEO = () => T_AUTO('视频-自动');

function item(id, category, name, icon, rules, target, priority = 20, description = '') {
  return {
    id, category_id: category, name, icon, rules, priority, enabled: true,
    kind: 'app', description, ...target,
  };
}

export function seedItems() {
  const x = [];
  // ---------------- AI ----------------
  const ai = 'ai';
  x.push(item('openai', ai, 'OpenAI / ChatGPT', '🧠', [D('openai.com'), D('chatgpt.com'), D('oaistatic.com'), D('oaiusercontent.com'), D('openaiapi.com')], T_AI(), 20, 'OpenAI 与 ChatGPT 官方域名'));
  x.push(item('anthropic', ai, 'Anthropic Claude', '🧠', [D('anthropic.com'), D('claude.ai'), D('claudeusercontent.com')], T_AI(), 20));
  x.push(item('gemini', ai, 'Google Gemini', '✨', [D('gemini.google.com'), D('aistudio.google.com'), D('ai.google.dev'), D('generativelanguage.googleapis.com'), D('makersuite.google.com'), D('bard.google.com'), D('deepmind.com'), D('deepmind.google')], T_AI(), 20));
  x.push(item('grok', ai, 'xAI Grok', '🧠', [D('x.ai'), D('grok.com')], T_AI(), 20));
  x.push(item('perplexity', ai, 'Perplexity', '🔎', [D('perplexity.ai')], T_AI(), 20));
  x.push(item('copilot', ai, 'Microsoft Copilot', '🪄', [E('copilot.microsoft.com'), D('copilot.github.com'), D('copilot-prod.microsoft.com')], T_AI(), 20));
  x.push(item('midjourney', ai, 'Midjourney', '🎨', [D('midjourney.com')], T_AI(), 20));
  x.push(item('huggingface', ai, 'Hugging Face', '🤗', [D('huggingface.co'), D('hf.co'), D('hf.space')], T_AI(), 20));
  x.push(item('cursor', ai, 'Cursor', '⌨️', [D('cursor.com'), D('cursor.sh')], T_AI(), 20));
  x.push(item('poe', ai, 'Poe', '💭', [D('poe.com')], T_AI(), 20));
  x.push(item('characterai', ai, 'Character.AI', '🎭', [D('character.ai')], T_AI(), 20));
  x.push(item('suno', ai, 'Suno', '🎵', [D('suno.com'), D('suno.ai')], T_AI(), 20));
  x.push(item('elevenlabs', ai, 'ElevenLabs', '🔊', [D('elevenlabs.io'), D('elevenlabs.com')], T_AI(), 20));
  x.push(item('runway', ai, 'Runway', '🎞️', [D('runwayml.com')], T_AI(), 20));
  x.push(item('civitai', ai, 'Civitai', '🖼️', [D('civitai.com')], T_AI(), 20));
  x.push(item('deepseek', ai, 'DeepSeek', '🐋', [D('deepseek.com'), D('deepseek.ai')], T_AI(), 20));
  x.push(item('mistral', ai, 'Mistral AI', '🌬️', [D('mistral.ai')], T_AI(), 20));
  x.push(item('cohere', ai, 'Cohere', '🧩', [D('cohere.com'), D('cohere.ai')], T_AI(), 20));
  x.push(item('groq', ai, 'Groq', '⚡', [D('groq.com')], T_AI(), 20));
  x.push(item('openrouter', ai, 'OpenRouter', '🧭', [D('openrouter.ai')], T_AI(), 20));
  x.push(item('replicate', ai, 'Replicate', '🔁', [D('replicate.com')], T_AI(), 20));
  x.push(item('fal', ai, 'fal.ai', '🎬', [D('fal.ai')], T_AI(), 20));
  x.push(item('ideogram', ai, 'Ideogram', '🔤', [D('ideogram.ai')], T_AI(), 20));
  x.push(item('blackforest', ai, 'Black Forest Labs', '🌲', [D('blackforestlabs.ai')], T_AI(), 20));

  // ---------------- Video / streaming ----------------
  const v = 'video';
  x.push(item('youtube', v, 'YouTube', '▶️', [G('youtube')], T_VIDEO(), 30, '使用 GeoSite youtube 规则集'));
  x.push(item('netflix', v, 'Netflix', '🎬', [G('netflix'), { type: 'geoip', value: 'netflix' }], T_VIDEO(), 30, '使用 GeoSite + GeoIP Netflix 规则集'));
  x.push(item('tiktok', v, 'TikTok', '🎵', [G('tiktok'), G('tiktok@!cn')], T_VIDEO(), 30));
  x.push(item('disneyplus', v, 'Disney+', '🏰', [D('disneyplus.com'), D('disney-plus.net'), D('bamgrid.com'), D('dssott.com'), D('disney.plus'), D('starplus.com'), D('hotstar.com')], T_DEFAULT(), 30));
  x.push(item('primevideo', v, 'Prime Video', '📺', [D('primevideo.com'), D('amazonvideo.com'), D('aiv-cdn.net'), D('aiv-delivery.net'), D('pv-cdn.net')], T_DEFAULT(), 30));
  x.push(item('hbomax', v, 'HBO Max', '🐉', [D('max.com'), D('hbomax.com'), D('hbomaxcdn.com'), D('warnermediacdn.com')], T_DEFAULT(), 30));
  x.push(item('hulu', v, 'Hulu', '📼', [D('hulu.com'), D('hulustream.com'), D('huluim.com')], T_DEFAULT(), 30));
  x.push(item('spotify', v, 'Spotify', '🎧', [D('spotify.com'), D('scdn.co'), D('spotifycdn.com'), D('spotifycdn.net')], T_DEFAULT(), 30));
  x.push(item('twitch', v, 'Twitch', '🎮', [D('twitch.tv'), D('ttvnw.net'), D('jtvnw.net'), D('twitchcdn.net')], T_DEFAULT(), 30));
  x.push(item('crunchyroll', v, 'Crunchyroll', '🍥', [D('crunchyroll.com'), D('vrv.co'), D('crunchyrollcdn.com')], T_DEFAULT(), 30));
  x.push(item('viu', v, 'Viu', '🎬', [D('viu.com'), D('viu.tv')], T_DEFAULT(), 30));
  x.push(item('bilibili-intl', v, 'Bilibili 国际版', '📺', [D('bilibili.tv'), D('bilivideo.tv')], T_DEFAULT(), 30));
  x.push(item('iqiyi-intl', v, '爱奇艺国际版', '🎬', [D('iq.com')], T_DEFAULT(), 30));

  // ---------------- Social ----------------
  const s = 'social';
  x.push(item('telegram', s, 'Telegram', '✈️', [D('telegram.org'), D('telegram.me'), D('t.me'), D('telegraph.org'), D('telegram-cdn.org')], T_DEFAULT(), 30));
  x.push(item('x', s, 'X / Twitter', '𝕏', [D('x.com'), D('twitter.com'), D('twimg.com'), D('t.co')], T_DEFAULT(), 30));
  x.push(item('meta', s, 'Meta（Facebook / Instagram / WhatsApp）', '📘', [D('facebook.com'), D('fbcdn.net'), D('facebook.net'), D('instagram.com'), D('cdninstagram.com'), D('whatsapp.com'), D('whatsapp.net'), D('wa.me'), D('threads.net'), D('threads.com'), D('messenger.com'), D('fb.com')], T_DEFAULT(), 30));
  x.push(item('discord', s, 'Discord', '🎧', [D('discord.com'), D('discordapp.com'), D('discord.gg'), D('discordcdn.com'), D('discordapp.net')], T_DEFAULT(), 30));
  x.push(item('reddit', s, 'Reddit', '👽', [D('reddit.com'), D('redd.it'), D('redditstatic.com'), D('redditmedia.com')], T_DEFAULT(), 30));
  x.push(item('signal', s, 'Signal', '🔐', [D('signal.org'), D('signal.me'), D('whisper.signal.org')], T_DEFAULT(), 30));
  x.push(item('linkedin', s, 'LinkedIn', '💼', [D('linkedin.com'), D('licdn.com')], T_DEFAULT(), 30));
  x.push(item('snapchat', s, 'Snapchat', '👻', [D('snapchat.com'), D('snap.com'), D('sc-cdn.net')], T_DEFAULT(), 30));
  x.push(item('line', s, 'LINE', '🟩', [D('line.me'), D('line-apps.com'), D('line-scdn.net')], T_DEFAULT(), 30));
  x.push(item('bluesky', s, 'Bluesky', '🦋', [D('bsky.app'), D('bsky.social')], T_DEFAULT(), 30));

  // ---------------- Games ----------------
  const gm = 'games';
  x.push(item('steam', gm, 'Steam', '🎮', [D('steampowered.com'), D('steamcommunity.com'), D('steamstatic.com'), D('steamcontent.com'), D('steamgames.com'), D('s.team')], T_DEFAULT(), 30));
  x.push(item('epic', gm, 'Epic Games', '🕹️', [D('epicgames.com'), D('epicgames.dev'), D('unrealengine.com'), D('fortnite.com')], T_DEFAULT(), 30));
  x.push(item('playstation', gm, 'PlayStation', '🎮', [D('playstation.com'), D('playstation.net'), D('sonyentertainmentnetwork.com')], T_DEFAULT(), 30));
  x.push(item('xbox', gm, 'Xbox', '🎮', [D('xbox.com'), D('xboxlive.com'), D('xboxservices.com'), D('xboxab.com')], T_DEFAULT(), 30));
  x.push(item('nintendo', gm, 'Nintendo', '🍄', [D('nintendo.com'), D('nintendo.net'), D('nintendoswitch.com'), D('nintendo-europe.com')], T_DEFAULT(), 30));
  x.push(item('ea', gm, 'EA / Origin', '⚽', [D('ea.com'), D('origin.com')], T_DEFAULT(), 30));
  x.push(item('battlenet', gm, '暴雪 / Battle.net', '❄️', [D('battle.net'), D('blizzard.com'), D('blizzardgames.com')], T_DEFAULT(), 30));
  x.push(item('riot', gm, 'Riot Games', '⚔️', [D('riotgames.com'), D('leagueoflegends.com'), D('valorant.com'), D('riotcdn.net')], T_DEFAULT(), 30));
  x.push(item('roblox', gm, 'Roblox', '🧱', [D('roblox.com'), D('rbxcdn.com'), D('robloxcdn.net')], T_DEFAULT(), 30));
  x.push(item('hoyoverse', gm, 'HoYoverse / 米哈游国际', '🌟', [D('hoyoverse.com'), D('genshinimpact.com')], T_DEFAULT(), 30));

  // ---------------- Development ----------------
  const dv = 'dev';
  x.push(item('github', dv, 'GitHub', '🐙', [G('github')], T_DEFAULT(), 30));
  x.push(item('gitlab', dv, 'GitLab', '🦊', [D('gitlab.com'), D('gitlab.io')], T_DEFAULT(), 30));
  x.push(item('npm', dv, 'npm', '📦', [D('npmjs.com'), D('npmjs.org')], T_DEFAULT(), 30));
  x.push(item('pypi', dv, 'PyPI', '🐍', [D('pypi.org'), D('pythonhosted.org')], T_DEFAULT(), 30));
  x.push(item('docker', dv, 'Docker Hub', '🐳', [D('docker.com'), D('docker.io'), D('dockerhub.com')], T_DEFAULT(), 30));
  x.push(item('stackoverflow', dv, 'Stack Overflow', '📚', [D('stackoverflow.com'), D('stackexchange.com'), D('sstatic.net')], T_DEFAULT(), 30));
  x.push(item('vercel', dv, 'Vercel', '▲', [D('vercel.com'), D('vercel.app')], T_DEFAULT(), 30));
  x.push(item('netlify', dv, 'Netlify', '🕸️', [D('netlify.com'), D('netlify.app')], T_DEFAULT(), 30));

  // ---------------- Shopping ----------------
  const sh = 'shopping';
  x.push(item('amazon', sh, 'Amazon', '🛒', [D('amazon.com'), D('amazon.co.uk'), D('amazon.de'), D('amazon.co.jp'), D('amazon.fr'), D('amazon.it'), D('amazon.es'), D('amazon.ca'), D('amazon.com.au'), D('amazon.in'), D('amazon.com.br'), D('amazon.sg'), D('amazon.ae'), D('media-amazon.com')], T_DEFAULT(), 30));
  x.push(item('ebay', sh, 'eBay', '🏷️', [D('ebay.com'), D('ebay.co.uk'), D('ebay.de')], T_DEFAULT(), 30));
  x.push(item('aliexpress', sh, 'AliExpress', '📦', [D('aliexpress.com'), D('aliexpress.us')], T_DEFAULT(), 30));
  x.push(item('temu', sh, 'Temu', '🛍️', [D('temu.com')], T_DEFAULT(), 30));
  x.push(item('shopee', sh, 'Shopee', '🧺', [D('shopee.com'), D('shopee.sg'), D('shopee.com.my'), D('shopee.co.id'), D('shopee.ph'), D('shopee.vn'), D('shopee.tw'), D('shopee.co.th')], T_DEFAULT(), 30));
  x.push(item('lazada', sh, 'Lazada', '🧺', [D('lazada.com'), D('lazada.sg'), D('lazada.co.th'), D('lazada.com.my'), D('lazada.vn'), D('lazada.com.ph'), D('lazada.co.id')], T_DEFAULT(), 30));
  x.push(item('walmart', sh, 'Walmart', '🏬', [D('walmart.com')], T_DEFAULT(), 30));

  // ---------------- Domestic ----------------
  const cn = 'cn';
  x.push(item('tencent', cn, '微信 / QQ / 腾讯', '💬', [D('qq.com'), D('weixin.qq.com'), D('wechat.com'), D('wx.qq.com'), D('tencent.com'), D('qpic.cn'), D('gtimg.cn'), D('servicewechat.com')], T_DOMESTIC(), 40));
  x.push(item('alipay', cn, '支付宝', '💰', [D('alipay.com'), D('alipayobjects.com'), D('antgroup.com')], T_DOMESTIC(), 40));
  x.push(item('taobao', cn, '淘宝 / 天猫', '🛒', [D('taobao.com'), D('tmall.com'), D('alibaba.com'), D('alicdn.com'), D('taobaocdn.com'), D('tbcache.com')], T_DOMESTIC(), 40));
  x.push(item('jd', cn, '京东', '🛍️', [D('jd.com'), D('jd.hk'), D('360buyimg.com')], T_DOMESTIC(), 40));
  x.push(item('baidu', cn, '百度', '🐾', [D('baidu.com'), D('bdstatic.com'), D('baidustatic.com')], T_DOMESTIC(), 40));
  x.push(item('douyin', cn, '抖音', '🎵', [D('douyin.com'), D('douyinvod.com'), D('douyincdn.com'), D('bytedance.com'), D('byteimg.com'), D('snssdk.com'), D('iesdouyin.com')], T_DOMESTIC(), 40));
  x.push(item('bilibili', cn, '哔哩哔哩（国内）', '📺', [D('bilibili.com'), D('bilivideo.com'), D('hdslb.com'), D('biliapi.net'), D('biliapi.com')], T_DOMESTIC(), 40));
  x.push(item('xiaohongshu', cn, '小红书', '📕', [D('xiaohongshu.com'), D('xhscdn.com'), D('xhslink.com')], T_DOMESTIC(), 40));
  x.push(item('meituan', cn, '美团', '🍜', [D('meituan.com'), D('meituan.net')], T_DOMESTIC(), 40));
  x.push(item('iqiyi', cn, '爱奇艺（国内）', '🎬', [D('iqiyi.com'), D('iqiyipic.com'), D('71.am'), D('qiyi.com')], T_DOMESTIC(), 40));
  x.push(item('youku', cn, '优酷', '📼', [D('youku.com'), D('ykimg.com'), D('tudou.com')], T_DOMESTIC(), 40));
  x.push(item('netease', cn, '网易', '🎵', [D('163.com'), D('126.net'), D('126.com'), D('netease.com')], T_DOMESTIC(), 40));
  x.push(item('weibo', cn, '微博', '👁️', [D('weibo.com'), D('sinaimg.cn'), D('sina.com.cn')], T_DOMESTIC(), 40));
  x.push(item('zhihu', cn, '知乎', '❓', [D('zhihu.com'), D('zhimg.com')], T_DOMESTIC(), 40));
  x.push(item('pinduoduo', cn, '拼多多', '🍎', [D('pinduoduo.com'), D('yangkeduo.com'), D('pddpic.com')], T_DOMESTIC(), 40));
  x.push(item('12306', cn, '铁路 12306', '🚄', [D('12306.cn'), D('12306.com')], T_DOMESTIC(), 40));

  // ---------------- Speed test ----------------
  x.push(item('speedtest', 'speed', '测速（OpenSpeedTest）', '⚡', [G('openspeedtest')], T_DEFAULT(), 50));

  return x;
}

function defaultPolicyForItem(it) {
  const id = String(it.id || '');
  const cat = String(it.category_id || '');
  if (id === 'deepseek') return '国内';
  if (cat === 'ai') return 'AI';
  if (cat === 'speed') return 'Speed';
  if (cat === 'games') return 'Games';
  if (cat === 'cn') return '国内';
  if (id === 'youtube') return 'Youtube';
  if (id === 'netflix') return 'Netflix';
  if (id === 'tiktok') return 'TikTok';
  if (id === 'github') return 'Github';
  if (id === 'npm') return 'Github';
  if (cat === 'video' || cat === 'social' || cat === 'shopping' || cat === 'dev') return '国外';
  return '其他';
}

function policyTarget(it) {
  return { target_mode: 'policy', target_value: defaultPolicyForItem(it), target_scope: '', target_subscription: '' };
}

function seed() {
  const version = Number(getSetting('seed_version', '0')) || 0;
  if (version < 1) {
    for (const c of SEED_CATEGORIES) saveCategory(c);
    for (const it of seedItems()) saveItem({ ...it, ...policyTarget(it) });
    setSetting('seed_version', '1');
    setSetting('last_applied_hash', '');
    setSetting('overlay_applied_hash', '');
    audit('seed', `seeded ${SEED_CATEGORIES.length} categories and ${seedItems().length} app items`);
  }
  if (version < 2) {
    const known = new Set(seedItems().map((x) => x.id));
    let changed = 0;
    for (const it of listItems()) {
      if (!known.has(it.id)) continue;
      saveItem({ ...it, ...policyTarget(it), enabled: 1 });
      changed++;
    }
    setSetting('seed_version', '2');
    setSetting('last_applied_hash', '');
    setSetting('overlay_applied_hash', '');
    audit('migrate-v2', `seed targets switched to OpenBox policies for ${changed} items`);
  }
  if (version < 3) {
    // The broad Cloudflare item overlapped the existing Speed policy's
    // explicit speed-test domains.  The base policy already covers it.
    deleteItem('cloudflare');
    const npm = getItem('npm');
    if (npm) saveItem({ ...npm, target_mode: 'policy', target_value: 'Github', target_scope: '', target_subscription: '' });
    const deepseek = getItem('deepseek');
    if (deepseek) saveItem({ ...deepseek, target_mode: 'policy', target_value: '国内', target_scope: '', target_subscription: '' });
    const hoyo = getItem('hoyoverse');
    if (hoyo) saveItem({ ...hoyo, rules: (hoyo.rules || []).filter((r) => !(r.type === 'domainSuffix' && r.value === 'mihoyo.com')) });
    setSetting('seed_version', '3');
    setSetting('overlay_applied_hash', '');
    audit('migrate-v3', 'removed broad cloudflare item; npm follows Github policy; DeepSeek follows 国内; removed mihoyo.com from HoYoverse');
  }
}
