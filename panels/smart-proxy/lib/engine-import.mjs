// One-way import of the smart-proxy library into the other installed proxy
// engines.  Nothing in this module starts or enables an engine.  The engines
// stay disabled while OpenBox is the data plane; each importer only prepares
// that engine's native rule format.
//
//   OpenBox      -> the existing safe overlay apply path (handled by server.mjs)
//   OpenClash    -> managed YAML fragment + Ruby merge hook in the custom
//                   overwrite script (injected on the next OpenClash start)
//   Passwall     -> a managed `splm` shunt node + `splm_*` shunt_rules sections
//   ShadowSocksR -> managed black/white/deny list blocks (class-based only)
//
// Every writer keeps a timestamped backup and never touches the engine's
// global enable switch.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { computeOverlay, classifyOutbound } from './overlay.mjs';

export const IMPORT_META_DIR = '/mnt/data/smart-proxy/imports';
const BACKUP_ROOT = '/mnt/data/smart-proxy/backups';
const OPENCLASH_CUSTOM = '/etc/openclash/custom';
const OPENCLASH_RULES = path.join(OPENCLASH_CUSTOM, 'splm_rules.yaml');
const OPENCLASH_MERGE = path.join(OPENCLASH_CUSTOM, 'splm_merge.rb');
const OPENCLASH_LAST = path.join(OPENCLASH_CUSTOM, 'splm_last.yaml');
const OPENCLASH_HOOK = path.join(OPENCLASH_CUSTOM, 'openclash_custom_overwrite.sh');
const OPENCLASH_HOOK_START = '# >>> SPLM_OPENCLASH_INJECT >>>';
const OPENCLASH_HOOK_END = '# <<< SPLM_OPENCLASH_INJECT <<<';
const PASSWALL_CONFIG_DIR = '/etc/config';
const PASSWALL_SECTION = 'splm';
const SSR_FILES = {
  proxy: '/etc/ssrplus/black.list',
  direct: '/etc/ssrplus/white.list',
  reject: '/etc/ssrplus/deny.list',
};
const SSR_BLOCK_START = '# >>> SPLM_MANAGED_BLOCK >>>';
const SSR_BLOCK_END = '# <<< SPLM_MANAGED_BLOCK <<<';
const GEOSITE_FILE = '/etc/openclash/GeoSite.dat';
const ENGINE_LABELS = {
  openbox: 'OpenBox', openclash: 'OpenClash', passwall: 'Passwall', shadowsocksr: 'ShadowSocksR Plus+',
};

function nowIso() { return new Date().toISOString(); }
function stamp() { return nowIso().replace(/[:.]/g, '-'); }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function readSafe(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }

function writeAtomic(file, content, mode) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.splm.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, mode == null ? undefined : { mode });
  fs.renameSync(tmp, file);
  if (mode != null) {
    try { fs.chmodSync(file, mode); } catch {}
  }
}

function writeJsonAtomic(file, value) {
  writeAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

function backupFiles(engine, files, backupRoot = BACKUP_ROOT) {
  const dir = path.join(backupRoot, `engine-import-${engine}-${stamp()}`);
  const manifest = [];
  ensureDir(dir);
  for (const source of files) {
    if (!source || !fs.existsSync(source)) continue;
    const rel = source.replace(/^\/+/, '').replace(/[\\/]+/g, '_');
    const target = path.join(dir, rel);
    fs.copyFileSync(source, target);
    try { fs.chmodSync(target, fs.statSync(source).mode); } catch {}
    manifest.push({ source, backup: target });
  }
  return { dir, files: manifest };
}

function uci(args, dir = null) {
  const argv = dir ? ['-c', dir, ...args] : args;
  return execFileSync('uci', argv, { encoding: 'utf8', timeout: 8000 }).trim();
}

function uciGet(key, dir = null) {
  try { return uci(['-q', 'get', key], dir); } catch { return ''; }
}

function uciShow(config, dir = null) {
  try { return uci(['-q', 'show', config], dir); } catch { return ''; }
}

function parseIntervalSeconds(value, fallback = 300) {
  const m = /^(\d+)/.exec(String(value || ''));
  return m ? Math.max(1, Number(m[1])) : fallback;
}

function isLoopbackGuard(r) {
  return r && r.action === 'reject' && Array.isArray(r.ip_cidr) && r.ip_cidr.length
    && r.ip_cidr.every((x) => x === '127.0.0.1/32' || x === '::1/128')
    && Array.isArray(r.port) && r.port.length > 0;
}

function isQuicReject(r) {
  return r && r.action === 'reject' && String(r.network || '').toLowerCase() === 'udp'
    && Array.isArray(r.port) && r.port.includes(443);
}

function isFallback(r) {
  return r && r.action === 'route' && !r.domain && !r.domain_suffix && !r.domain_keyword
    && !r.ip_cidr && !r.rule_set && !r.source_ip_cidr && !r.port && !r.network;
}

function primaryKinds(r) {
  const kinds = [];
  if (Array.isArray(r.domain) && r.domain.length) kinds.push('domain');
  if (Array.isArray(r.domain_suffix) && r.domain_suffix.length) kinds.push('domain_suffix');
  if (Array.isArray(r.domain_keyword) && r.domain_keyword.length) kinds.push('domain_keyword');
  if (Array.isArray(r.ip_cidr) && r.ip_cidr.length) kinds.push('ip_cidr');
  if (Array.isArray(r.rule_set) && r.rule_set.length) kinds.push('rule_set');
  if (Array.isArray(r.source_ip_cidr) && r.source_ip_cidr.length) kinds.push('source_ip_cidr');
  return kinds;
}

function splitCidrs(list) {
  const v4 = [];
  const v6 = [];
  for (const raw of list || []) {
    const s = String(raw || '').trim();
    if (!s) continue;
    if (s.includes(':')) v6.push(s);
    else v4.push(s);
  }
  return { v4, v6 };
}

function escapeRegexp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeDomain(value) {
  return String(value || '').trim().toLowerCase().replace(/^\.+/, '');
}

function sanitizeYamlComment(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').replace(/#/g, '');
}

async function buildModel() {
  const c = await computeOverlay({ validate: false });
  if (!c.ok) throw new Error((c.errors || []).join('；') || '无法计算智能分流规则模型');
  const byTag = new Map((c.config.outbounds || []).map((o) => [o.tag, o]));
  const rules = [];
  for (const r of c.desired.routeRules || []) {
    if (!r || isLoopbackGuard(r)) continue;
    const outbound = r.outbound ? String(r.outbound) : '';
    const cls = outbound ? classifyOutbound(outbound, byTag) : (r.action === 'reject' ? 'reject' : 'proxy');
    rules.push({ ...r, _class: cls, _outbound: outbound, _outboundInfo: outbound ? byTag.get(outbound) || null : null });
  }
  const autoTags = new Set(c.desired.autoTags || []);
  const autoInfo = new Map((c.desired.autoGroups || []).map((g) => [g.tag, g]));
  return {
    computed: c,
    rules,
    autoTags,
    autoInfo,
    warnings: c.warnings || [],
  };
}

function classifyRule(r) {
  if (r._class) return r._class;
  if (r.action === 'reject') return 'reject';
  return 'proxy';
}

function targetClassLabel(r) {
  if (r._outbound) return r._outbound;
  return r.action === 'reject' ? '拒绝' : '直连';
}

export function writeImportMeta(engine, meta) {
  ensureDir(IMPORT_META_DIR);
  writeJsonAtomic(path.join(IMPORT_META_DIR, `${engine}.json`), {
    engine, at: nowIso(), ...meta,
  });
}

// ---------------------------------------------------------------------------
// OpenClash
// ---------------------------------------------------------------------------

const OPENCLASH_MERGE_RB = String.raw`#!/usr/bin/env ruby
require 'yaml'

config_path, fragment_path, last_path = ARGV
exit 0 unless config_path && File.file?(config_path)
exit 0 unless fragment_path && File.file?(fragment_path)
last_path ||= File.join(File.dirname(fragment_path), 'splm_last.yaml')

begin
  fragment = YAML.load_file(fragment_path, aliases: true)
  config = YAML.load_file(config_path, aliases: true)
  unless fragment.is_a?(Hash) && config.is_a?(Hash)
    warn '[splm] OpenClash config or fragment is not a mapping, skip'
    exit 0
  end

  proxies = (config['proxies'].is_a?(Array) ? config['proxies'] : [])
    .select { |p| p.is_a?(Hash) && p['name'] }
    .map { |p| p['name'].to_s }
  providers = config['proxy-providers'].is_a?(Hash) ? config['proxy-providers'].keys.map(&:to_s) : []
  groups = config['proxy-groups'].is_a?(Array) ? config['proxy-groups'] : []
  group_names = groups.select { |g| g.is_a?(Hash) && g['name'] }.map { |g| g['name'].to_s }

  if proxies.empty? && providers.empty? && group_names.empty?
    warn '[splm] OpenClash has no proxies/proxy-providers/groups yet, skip injecting rules'
    exit 0
  end

  old = {}
  if File.file?(last_path)
    begin
      old = YAML.load_file(last_path, aliases: true) || {}
    rescue StandardError
      old = {}
    end
  end
  old_rules = old['rules'].is_a?(Array) ? old['rules'].map(&:to_s) : []
  cur_rules = fragment['rules'].is_a?(Array) ? fragment['rules'].map(&:to_s) : []
  old_groups = old['groups'].is_a?(Array) ? old['groups'] : []
  cur_groups = fragment['groups'].is_a?(Array) ? fragment['groups'] : []

  remove_rules = {}
  (old_rules + cur_rules).each { |r| remove_rules[r] = true }
  config['rules'] = (config['rules'].is_a?(Array) ? config['rules'] : []).reject { |r| remove_rules[r.to_s] }

  old_group_names = {}
  (old_groups + cur_groups).each do |g|
    next unless g.is_a?(Hash) && g['name']
    old_group_names[g['name'].to_s] = true
  end
  groups = groups.reject { |g| g.is_a?(Hash) && old_group_names[g['name'].to_s] }
  group_names = groups.select { |g| g.is_a?(Hash) && g['name'] }.map { |g| g['name'].to_s }

  existing = {}
  (group_names + proxies).each { |n| existing[n] = true }
  base_members = (group_names + proxies).uniq

  cur_groups.each do |g|
    next unless g.is_a?(Hash) && g['name']
    name = g['name'].to_s
    next if name.empty? || existing[name]
    type = g['type'].to_s == 'url-test' ? 'url-test' : 'select'
    ng = { 'name' => name, 'type' => type }
    if type == 'url-test'
      members = base_members.dup
      members = ['DIRECT'] if members.empty? && providers.empty?
      ng['proxies'] = members unless members.empty?
      ng['use'] = providers unless providers.empty?
      ng['url'] = g['url'].to_s.empty? ? 'http://www.gstatic.com/generate_204' : g['url'].to_s
      ng['interval'] = (g['interval'] || 300).to_i
      ng['tolerance'] = (g['tolerance'] || 50).to_i
    else
      members = (base_members + ['DIRECT']).uniq
      ng['proxies'] = members unless members.empty?
      ng['use'] = providers unless providers.empty?
      ng['proxies'] = ['DIRECT'] if ng['proxies'].nil? && ng['use'].nil?
    end
    groups << ng
    existing[name] = true
  end
  config['proxy-groups'] = groups
  config['rules'] = cur_rules + config['rules']
  seen = {}
  config['rules'] = config['rules'].select do |r|
    key = r.to_s
    next false if seen[key]
    seen[key] = true
    true
  end

  tmp = "#{config_path}.splm.tmp"
  File.open(tmp, 'w') { |f| YAML.dump(config, f) }
  File.rename(tmp, config_path)
  File.write(last_path, YAML.dump({
    'generatedAt' => fragment['generatedAt'],
    'rules' => cur_rules,
    'groups' => cur_groups
  }))
  warn "[splm] injected #{cur_rules.size} rules and #{cur_groups.size} groups into OpenClash"
rescue StandardError => e
  warn "[splm] OpenClash merge failed: #{e.class}: #{e.message}"
end
`;

function openclashGroupName(policy, used) {
  let base = `SPLM-${String(policy || 'group').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '') || 'group'}`;
  let name = base;
  let i = 2;
  while (used.has(name)) name = `${base}-${i++}`;
  used.add(name);
  return name;
}

function buildOpenClashPlan(model) {
  const warnings = [];
  const notes = [];
  const groupMap = new Map();
  const groups = [];
  const used = new Set();
  const lines = [];
  let skippedQuic = 0;
  let skippedUnsupported = 0;
  let fallbackSkipped = false;

  const groupFor = (policy) => {
    if (groupMap.has(policy)) return groupMap.get(policy);
    const usedInfo = model.autoInfo.get(policy);
    const auto = model.autoTags.has(policy);
    const name = openclashGroupName(policy, used);
    const group = {
      name,
      policy,
      type: auto ? 'url-test' : 'select',
      url: usedInfo?.url || '',
      interval: parseIntervalSeconds(usedInfo?.interval, 300),
      tolerance: Number(usedInfo?.tolerance) || 50,
    };
    groupMap.set(policy, name);
    groups.push(group);
    return name;
  };

  const targetFor = (r) => {
    if (r.action === 'reject') return 'REJECT';
    if (classifyRule(r) === 'direct') return 'DIRECT';
    if (classifyRule(r) === 'reject') return 'REJECT';
    return groupFor(r._outbound || 'group');
  };

  for (const r of model.rules) {
    if (r.invert) {
      warnings.push(`跳过取反规则（${targetClassLabel(r)}）`);
      skippedUnsupported++;
      continue;
    }
    if (isQuicReject(r)) {
      skippedQuic++;
      continue;
    }
    if (isFallback(r)) {
      fallbackSkipped = true;
      continue;
    }
    if (r.action !== 'route' && r.action !== 'reject') {
      skippedUnsupported++;
      continue;
    }
    const kinds = primaryKinds(r);
    if (kinds.length > 1 || (kinds.length && (r.port || r.network))) {
      warnings.push(`跳过无法用单条 OpenClash 规则表达的复合条件（${targetClassLabel(r)}）`);
      skippedUnsupported++;
      continue;
    }
    if (!kinds.length) {
      if (Array.isArray(r.port) && r.port.length) {
        const target = targetFor(r);
        for (const p of r.port) {
          if (r.network) lines.push(`AND,((NETWORK,${String(r.network).toUpperCase()}),(DST-PORT,${p})),${target}`);
          else lines.push(`DST-PORT,${p},${target}`);
        }
      } else if (r.network) {
        lines.push(`NETWORK,${String(r.network).toUpperCase()},${targetFor(r)}`);
      } else if (r.action === 'reject') {
        warnings.push('跳过一个没有任何匹配条件的拒绝规则');
        skippedUnsupported++;
      } else {
        fallbackSkipped = true;
      }
      continue;
    }
    const target = targetFor(r);
    const kind = kinds[0];
    if (kind === 'domain') {
      for (const d of r.domain) lines.push(`DOMAIN,${d},${target}`);
    } else if (kind === 'domain_suffix') {
      for (const d of r.domain_suffix) lines.push(`DOMAIN-SUFFIX,${d},${target}`);
    } else if (kind === 'domain_keyword') {
      for (const d of r.domain_keyword) lines.push(`DOMAIN-KEYWORD,${d},${target}`);
    } else if (kind === 'ip_cidr') {
      const { v4, v6 } = splitCidrs(r.ip_cidr);
      for (const c of v4) lines.push(`IP-CIDR,${c},${target},no-resolve`);
      for (const c of v6) lines.push(`IP-CIDR6,${c},${target},no-resolve`);
    } else if (kind === 'source_ip_cidr') {
      const { v4, v6 } = splitCidrs(r.source_ip_cidr);
      for (const c of v4) lines.push(`SRC-IP-CIDR,${c},${target}`);
      for (const c of v6) lines.push(`SRC-IP-CIDR6,${c},${target}`);
    } else if (kind === 'rule_set') {
      for (const tag of r.rule_set) {
        if (tag.startsWith('geosite-')) {
          lines.push(`GEOSITE,${tag.slice('geosite-'.length)},${target}`);
        } else if (tag.startsWith('geoip-')) {
          lines.push(`GEOIP,${tag.slice('geoip-'.length)},${target},no-resolve`);
        } else {
          warnings.push(`跳过无法映射的规则集 ${tag}`);
          skippedUnsupported++;
        }
      }
    }
    if (r._outboundInfo && r._outboundInfo.server) {
      warnings.push(`节点目标「${r._outbound}」在 OpenClash 中映射为 SPLM 组，需手动在组内选择对应节点`);
    }
  }

  if (skippedQuic) notes.push(`跳过 ${skippedQuic} 条“仅拒绝 UDP/443”规则；OpenClash 的 disable_udp_quic 开关负责等价行为`);
  if (fallbackSkipped) notes.push('未导入兜底规则；未匹配流量仍按 OpenClash 自身规则处理');
  if (!skippedUnsupported && model.autoTags.size) notes.push('自动优选策略映射为 OpenClash url-test 组，成员来自当前 OpenClash 节点');

  const seen = new Set();
  const rules = [];
  for (const line of lines) {
    if (seen.has(line)) continue;
    seen.add(line);
    rules.push(line);
  }
  return {
    rules,
    groups,
    warnings: [...new Set(warnings)],
    notes: [...new Set(notes)],
    counts: { rules: rules.length, groups: groups.length, skippedQuic, skippedUnsupported },
    groupMap: Object.fromEntries(groupMap.entries()),
  };
}

function ensureOpenClashHook() {
  if (!fs.existsSync(OPENCLASH_HOOK)) {
    const content = `#!/bin/sh
# SPLM generated custom overwrite hook
${OPENCLASH_HOOK_START}
if command -v ruby >/dev/null 2>&1 && [ -f "${OPENCLASH_RULES}" ] && [ -f "${OPENCLASH_MERGE}" ] && [ -f "$1" ]; then
    ruby "${OPENCLASH_MERGE}" "$1" "${OPENCLASH_RULES}" >> /tmp/openclash.log 2>&1
fi
${OPENCLASH_HOOK_END}
exit 0
`;
    writeAtomic(OPENCLASH_HOOK, content, 0o755);
    return { changed: true, created: true };
  }
  let content = readSafe(OPENCLASH_HOOK);
  const block = `${OPENCLASH_HOOK_START}
if command -v ruby >/dev/null 2>&1 && [ -f "${OPENCLASH_RULES}" ] && [ -f "${OPENCLASH_MERGE}" ] && [ -f "$1" ]; then
    ruby "${OPENCLASH_MERGE}" "$1" "${OPENCLASH_RULES}" >> /tmp/openclash.log 2>&1
fi
${OPENCLASH_HOOK_END}`;
  const start = content.indexOf(OPENCLASH_HOOK_START);
  const end = content.indexOf(OPENCLASH_HOOK_END);
  if (start >= 0 && end > start) {
    content = content.slice(0, start) + block + content.slice(end + OPENCLASH_HOOK_END.length);
  } else {
    const idx = content.lastIndexOf('\nexit 0');
    if (idx >= 0) content = content.slice(0, idx) + '\n' + block + content.slice(idx);
    else content = content.replace(/\s*$/, '') + '\n\n' + block + '\n';
  }
  writeAtomic(OPENCLASH_HOOK, content, 0o755);
  return { changed: true, created: false };
}

function openclashState() {
  const enabled = uciGet('openclash.config.enable') === '1';
  const configPath = uciGet('openclash.config.config_path');
  let configs = 0;
  try { configs = fs.readdirSync('/etc/openclash/config').filter((f) => /\.(ya?ml|conf)$/i.test(f)).length; } catch {}
  return { enabled, configPath, configExists: Boolean(configPath && fs.existsSync(configPath)), configs };
}

function openclashFragmentYaml(plan) {
  const lines = [];
  lines.push(`generatedAt: ${JSON.stringify(nowIso())}`);
  lines.push('source: "smart-proxy"');
  if (plan.rules.length) {
    lines.push('rules:');
    for (const r of plan.rules) lines.push(`  - ${JSON.stringify(r)}`);
  } else lines.push('rules: []');
  if (plan.groups.length) {
    lines.push('groups:');
    for (const g of plan.groups) {
      lines.push(`  - name: ${JSON.stringify(g.name)}`);
      lines.push(`    policy: ${JSON.stringify(g.policy || '')}`);
      lines.push(`    type: ${JSON.stringify(g.type || 'select')}`);
      lines.push(`    url: ${JSON.stringify(g.url || '')}`);
      lines.push(`    interval: ${Number(g.interval) || 300}`);
      lines.push(`    tolerance: ${Number(g.tolerance) || 50}`);
    }
  } else lines.push('groups: []');
  return lines.join('\n') + '\n';
}

export async function importOpenClash() {
  if (!fs.existsSync('/etc/init.d/openclash')) throw new Error('OpenClash 未安装');
  const model = await buildModel();
  const plan = buildOpenClashPlan(model);
  const state = openclashState();
  const hadHook = fs.existsSync(OPENCLASH_HOOK) && readSafe(OPENCLASH_HOOK).includes(OPENCLASH_HOOK_START);
  const backup = backupFiles('openclash', [
    ...(!hadHook ? [OPENCLASH_HOOK] : []),
    OPENCLASH_RULES, OPENCLASH_MERGE, OPENCLASH_LAST,
  ]);
  ensureDir(OPENCLASH_CUSTOM);
  writeAtomic(OPENCLASH_RULES, openclashFragmentYaml(plan));
  writeAtomic(OPENCLASH_MERGE, OPENCLASH_MERGE_RB, 0o755);
  const hook = ensureOpenClashHook();
  // Keep the hook script runnable even if the import is repeated.
  try { fs.chmodSync(OPENCLASH_HOOK, 0o755); } catch {}
  const notes = [...plan.notes];
  if (!state.enabled) notes.push('OpenClash 当前未启用；规则文件已准备，启动 OpenClash 时自动注入');
  if (!state.configExists) notes.push('OpenClash 尚未配置可用的配置文件；配置并启动后规则才会注入');
  const meta = {
    ok: true,
    summary: `已准备 ${plan.rules.length} 条 OpenClash 规则、${plan.groups.length} 个 SPLM 策略组`,
    warnings: [...new Set([...model.warnings, ...plan.warnings])],
    notes: [...new Set(notes)],
    counts: plan.counts,
    groupMap: plan.groupMap,
    files: [OPENCLASH_RULES, OPENCLASH_MERGE, OPENCLASH_HOOK],
    backupDir: backup.dir,
    hookChanged: hook.changed,
  };
  writeImportMeta('openclash', meta);
  return meta;
}

// ---------------------------------------------------------------------------
// Passwall
// ---------------------------------------------------------------------------

function passwallNodeSections(uciDir) {
  const nodes = [];
  for (const line of uciShow('passwall', uciDir).split(/\r?\n/)) {
    const m = /^passwall\.([A-Za-z0-9_]+)=nodes$/.exec(line.trim());
    if (m) nodes.push(m[1]);
  }
  return nodes;
}

function passwallRealNode(uciDir) {
  for (const id of passwallNodeSections(uciDir)) {
    const protocol = uciGet(`passwall.${id}.protocol`, uciDir);
    if (protocol && !['_shunt', '_balancing', '_iface'].includes(protocol)) return id;
  }
  return '';
}

function buildPasswallPlan(model) {
  const warnings = [];
  const notes = [];
  const sections = [];
  let skippedQuic = 0;
  let skippedDevice = 0;
  let skippedPort = 0;
  let skippedUnsupported = 0;
  let fallbackSkipped = false;
  let seq = 0;
  for (const r of model.rules) {
    if (r.invert) {
      warnings.push(`跳过取反规则（${targetClassLabel(r)}）`);
      skippedUnsupported++;
      continue;
    }
    if (isQuicReject(r)) {
      skippedQuic++;
      continue;
    }
    if (isFallback(r)) {
      fallbackSkipped = true;
      continue;
    }
    if (r.action !== 'route' && r.action !== 'reject') {
      skippedUnsupported++;
      continue;
    }
    const kinds = primaryKinds(r);
    if (Array.isArray(r.source_ip_cidr) && r.source_ip_cidr.length) {
      skippedDevice++;
      continue;
    }
    if (r.port || r.network) {
      skippedPort++;
      continue;
    }
    if (kinds.length !== 1) {
      warnings.push(`跳过无法用 Passwall shunt_rules 表达的复合规则（${targetClassLabel(r)}）`);
      skippedUnsupported++;
      continue;
    }
    const domainLines = [];
    const ipLines = [];
    const kind = kinds[0];
    if (kind === 'domain') {
      for (const d of r.domain) domainLines.push(`full:${normalizeDomain(d)}`);
    } else if (kind === 'domain_suffix') {
      for (const d of r.domain_suffix) domainLines.push(`domain:${normalizeDomain(d)}`);
    } else if (kind === 'domain_keyword') {
      for (const d of r.domain_keyword) domainLines.push(`regexp:.*${escapeRegexp(d)}.*`);
    } else if (kind === 'ip_cidr') {
      for (const c of r.ip_cidr) ipLines.push(String(c));
    } else if (kind === 'rule_set') {
      for (const tag of r.rule_set) {
        if (tag.startsWith('geosite-')) domainLines.push(`geosite:${tag.slice('geosite-'.length)}`);
        else if (tag.startsWith('geoip-')) ipLines.push(`geoip:${tag.slice('geoip-'.length)}`);
        else {
          warnings.push(`跳过无法映射的规则集 ${tag}`);
          skippedUnsupported++;
        }
      }
    }
    if (!domainLines.length && !ipLines.length) {
      skippedUnsupported++;
      continue;
    }
    const cls = classifyRule(r);
    const target = cls === 'direct' ? '_direct' : (cls === 'reject' || r.action === 'reject' ? '_blackhole' : '_default');
    const label = targetClassLabel(r);
    sections.push({
      name: `splm_${seq++}`,
      target,
      remarks: `SPLM ${label}`,
      domainLines: [...new Set(domainLines)],
      ipLines: [...new Set(ipLines)],
    });
    if (r._outboundInfo && r._outboundInfo.server) {
      warnings.push(`节点目标「${r._outbound}」在 Passwall 中映射为 _default，需手动选择对应节点`);
    }
  }
  if (skippedQuic) notes.push(`跳过 ${skippedQuic} 条“仅拒绝 UDP/443”规则；Passwall 的 UDP 丢弃端口设置负责等价行为`);
  if (fallbackSkipped) notes.push('未创建兜底规则；未匹配流量由 splm 分流节点的 default_node 决定');
  if (skippedDevice) warnings.push(`跳过 ${skippedDevice} 条按设备源 IP 的策略规则；Passwall 需在“访问控制”中单独配置`);
  if (skippedPort) warnings.push(`跳过 ${skippedPort} 条按端口/协议的规则；Passwall shunt_rules 不支持这类条件`);
  return {
    sections,
    warnings: [...new Set(warnings)],
    notes: [...new Set(notes)],
    counts: {
      sections: sections.length, skippedQuic, skippedDevice, skippedPort,
      skippedUnsupported,
      domains: sections.reduce((n, s) => n + s.domainLines.length, 0),
      ips: sections.reduce((n, s) => n + s.ipLines.length, 0),
    },
  };
}

export async function importPasswall({ uciDir = PASSWALL_CONFIG_DIR, backupRoot = BACKUP_ROOT } = {}) {
  if (!fs.existsSync('/etc/init.d/passwall')) throw new Error('Passwall 未安装');
  const configFile = path.join(uciDir, 'passwall');
  if (!fs.existsSync(configFile)) throw new Error(`Passwall 配置不存在：${configFile}`);
  const model = await buildModel();
  const plan = buildPasswallPlan(model);
  if (!plan.sections.length) throw new Error('没有可导入的 Passwall 规则');
  const existingNode = uciGet(`passwall.${PASSWALL_SECTION}`, uciDir);
  const managed = uciGet(`passwall.${PASSWALL_SECTION}.splm_managed`, uciDir);
  if (existingNode && managed !== '1') {
    throw new Error(`Passwall 已存在同名节点 ${PASSWALL_SECTION}，且不是本面板创建；为避免覆盖已拒绝导入`);
  }
  const oldSections = uciShow('passwall', uciDir).split(/\r?\n/)
    .map((line) => /^passwall\.([A-Za-z0-9_]+)=shunt_rules$/.exec(line.trim()))
    .filter(Boolean).map((m) => m[1]);
  const managedOld = oldSections.filter((name) => name === PASSWALL_SECTION || name.startsWith(`${PASSWALL_SECTION}_`));
  if (managedOld.length && managed !== '1') {
    throw new Error('检测到既有的 splm_* 分流规则但不是本面板创建；为避免误删已拒绝导入');
  }
  const backup = backupFiles('passwall', [configFile], backupRoot);
  // Remove the old node as well so no stale option points at a deleted rule.
  if (existingNode) {
    try { uci(['-q', 'delete', `passwall.${PASSWALL_SECTION}`], uciDir); } catch {}
  }
  const realNode = passwallRealNode(uciDir);
  for (const name of managedOld) {
    try { uci(['-q', 'delete', `passwall.${name}`], uciDir); } catch {}
  }
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}=nodes`], uciDir);
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.remarks=SPLM 智能分流（面板导入）`], uciDir);
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.type=Xray`], uciDir);
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.protocol=_shunt`], uciDir);
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.domainStrategy=IPOnDemand`], uciDir);
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.splm_managed=1`], uciDir);
  uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.default_node=${realNode || 'nil'}`], uciDir);
  for (const sec of plan.sections) {
    uci(['-q', 'set', `passwall.${sec.name}=shunt_rules`], uciDir);
    uci(['-q', 'set', `passwall.${sec.name}.remarks=${sec.remarks}`], uciDir);
    if (sec.domainLines.length) uci(['-q', 'set', `passwall.${sec.name}.domain_list=${sec.domainLines.join('\n')}`], uciDir);
    if (sec.ipLines.length) uci(['-q', 'set', `passwall.${sec.name}.ip_list=${sec.ipLines.join('\n')}`], uciDir);
    uci(['-q', 'set', `passwall.${PASSWALL_SECTION}.${sec.name}=${sec.target}`], uciDir);
  }
  uci(['-q', 'commit', 'passwall'], uciDir);
  const notes = [...plan.notes];
  if (!realNode) notes.push('Passwall 当前没有可用的真实节点；代理类规则指向 _default，请先添加节点并设置 splm 的默认节点');
  notes.push('未修改 Passwall 的全局主节点选择，也未启动 Passwall；请手动选择分流节点 splm 后再启用');
  const meta = {
    ok: true,
    summary: `已创建/更新 Passwall 分流节点 splm：${plan.sections.length} 条规则段、${plan.counts.domains} 个域名条件、${plan.counts.ips} 个 IP 条件`,
    warnings: [...new Set([...model.warnings, ...plan.warnings])],
    notes: [...new Set(notes)],
    counts: plan.counts,
    files: [configFile],
    backupDir: backup.dir,
    defaultNode: realNode || 'nil',
    sectionNames: plan.sections.map((s) => s.name),
  };
  writeImportMeta('passwall', meta);
  return meta;
}

// ---------------------------------------------------------------------------
// GeoSite extraction for ShadowSocksR Plus+
// ---------------------------------------------------------------------------

function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    value |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [value >>> 0, pos];
    shift += 7;
    if (shift > 56) throw new Error('varint too long');
  }
  throw new Error('truncated varint');
}

function skipWire(buf, pos, wire) {
  if (wire === 0) return readVarint(buf, pos)[1];
  if (wire === 1) return pos + 8;
  if (wire === 2) {
    const [len, p] = readVarint(buf, pos);
    return p + len;
  }
  if (wire === 5) return pos + 4;
  throw new Error(`unsupported wire type ${wire}`);
}

function parseGeositeDomain(buf, start, end, out) {
  let pos = start;
  let type = -1;
  let value = '';
  while (pos < end) {
    const [key, p1] = readVarint(buf, pos);
    pos = p1;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      const [v, p2] = readVarint(buf, pos);
      pos = p2;
      if (field === 1) type = v;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      const stop = pos + len;
      if (stop > end) throw new Error('domain field out of range');
      if (field === 2) value = buf.slice(pos, stop).toString('utf8');
      pos = stop;
    } else {
      pos = skipWire(buf, pos, wire);
    }
  }
  // 2 = Domain (suffix), 3 = Full (exact). SSR's dnsmasq lists cannot
  // distinguish exact from suffix, so both are exported as the same value.
  if ((type === 2 || type === 3) && value) {
    const domain = normalizeDomain(value);
    if (domain && /^[a-z0-9._-]+$/i.test(domain)) out.add(domain);
  }
}

export function extractGeositeDomains(requestedTags) {
  const requested = [...new Set(requestedTags.map((t) => String(t || '').toLowerCase()).filter(Boolean))];
  const wanted = new Set();
  for (const tag of requested) {
    wanted.add(tag);
    const base = tag.split('@')[0];
    if (base) wanted.add(base);
  }
  const found = new Map();
  for (const tag of wanted) found.set(tag, new Set());
  const buf = fs.readFileSync(GEOSITE_FILE);
  let pos = 0;
  while (pos < buf.length) {
    const [key, p1] = readVarint(buf, pos);
    pos = p1;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire !== 2) {
      pos = skipWire(buf, pos, wire);
      continue;
    }
    const [len, p2] = readVarint(buf, pos);
    pos = p2;
    const stop = pos + len;
    if (stop > buf.length) throw new Error('top-level field out of range');
    if (field !== 1) {
      pos = stop;
      continue;
    }
    // GeoSite entry: field 1 = tag, field 2 = repeated Domain.
    let ep = pos;
    let tag = '';
    let domainsSeen = false;
    const pendingDomains = [];
    while (ep < stop) {
      const [ek, ep1] = readVarint(buf, ep);
      ep = ep1;
      const ef = ek >>> 3;
      const ew = ek & 7;
      if (ew === 2) {
        const [elen, ep2] = readVarint(buf, ep);
        ep = ep2;
        const estop = ep + elen;
        if (estop > stop) throw new Error('entry field out of range');
        if (ef === 1) {
          tag = buf.slice(ep, estop).toString('utf8').toLowerCase();
        } else if (ef === 2) {
          if (!tag) pendingDomains.push([ep, estop]);
          else if (wanted.has(tag)) {
            domainsSeen = true;
            parseGeositeDomain(buf, ep, estop, found.get(tag));
          }
        }
        ep = estop;
      } else {
        ep = skipWire(buf, ep, ew);
      }
    }
    if (tag && wanted.has(tag) && pendingDomains.length) {
      for (const [s, e] of pendingDomains) parseGeositeDomain(buf, s, e, found.get(tag));
    }
    pos = stop;
  }
  const result = {};
  for (const tag of requested) {
    let set = found.get(tag);
    if ((!set || !set.size) && tag.includes('@')) set = found.get(tag.split('@')[0]);
    result[tag] = set ? [...set] : [];
  }
  return result;
}

// ---------------------------------------------------------------------------
// ShadowSocksR Plus+
// ---------------------------------------------------------------------------

function buildSsrPlan(model) {
  const warnings = [];
  const notes = [];
  const classMaps = {
    direct: new Map(),
    proxy: new Map(),
    reject: new Map(),
  };
  let skippedQuic = 0;
  let skippedDevice = 0;
  let skippedIp = 0;
  let skippedPort = 0;
  let skippedKeyword = 0;
  let skippedUnsupported = 0;
  let fallbackSkipped = false;
  let exactBroadened = 0;
  const geositeTags = new Set();
  for (const r of model.rules) {
    for (const tag of r.rule_set || []) {
      if (String(tag).startsWith('geosite-')) geositeTags.add(String(tag).slice('geosite-'.length));
    }
  }
  let geosite = {};
  try {
    if (geositeTags.size) geosite = extractGeositeDomains([...geositeTags]);
  } catch (e) {
    warnings.push(`GeoSite 展开失败，相关规则未导入：${e.message}`);
  }

  const addDomain = (cls, group, raw) => {
    const domain = normalizeDomain(raw);
    if (!domain || !/^[a-z0-9._-]+$/i.test(domain)) return false;
    const map = classMaps[cls];
    let set = map.get(group);
    if (!set) {
      set = new Set();
      map.set(group, set);
    }
    if (set.has(domain)) return false;
    set.add(domain);
    return true;
  };

  for (const r of model.rules) {
    if (r.invert) {
      skippedUnsupported++;
      continue;
    }
    if (isQuicReject(r)) {
      skippedQuic++;
      continue;
    }
    if (isFallback(r)) {
      fallbackSkipped = true;
      continue;
    }
    if (r.action !== 'route' && r.action !== 'reject') {
      skippedUnsupported++;
      continue;
    }
    const cls = r.action === 'reject' ? 'reject' : classifyRule(r);
    if (cls !== 'direct' && cls !== 'proxy' && cls !== 'reject') {
      skippedUnsupported++;
      continue;
    }
    const group = targetClassLabel(r);
    const kinds = primaryKinds(r);
    if (Array.isArray(r.source_ip_cidr) && r.source_ip_cidr.length) {
      skippedDevice++;
      continue;
    }
    if (Array.isArray(r.ip_cidr) && r.ip_cidr.length) {
      skippedIp++;
      continue;
    }
    if (r.port || r.network) {
      skippedPort++;
      continue;
    }
    if (Array.isArray(r.domain_keyword) && r.domain_keyword.length) {
      skippedKeyword++;
      continue;
    }
    if (kinds.length !== 1) {
      warnings.push(`跳过无法用 SSR 列表表达的复合规则（${group}）`);
      skippedUnsupported++;
      continue;
    }
    const kind = kinds[0];
    if (kind === 'domain') {
      for (const d of r.domain) {
        addDomain(cls, group, d);
        exactBroadened++;
      }
    } else if (kind === 'domain_suffix') {
      for (const d of r.domain_suffix) addDomain(cls, group, d);
    } else if (kind === 'rule_set') {
      for (const tag of r.rule_set) {
        if (tag.startsWith('geosite-')) {
          const domains = geosite[tag.slice('geosite-'.length)] || [];
          for (const d of domains) addDomain(cls, group, d);
          if (!domains.length) warnings.push(`GeoSite 标签 ${tag.slice('geosite-'.length)} 没有可展开的域名`);
        } else if (tag.startsWith('geoip-')) {
          skippedIp++;
        } else {
          warnings.push(`跳过无法映射的规则集 ${tag}`);
          skippedUnsupported++;
        }
      }
    }
  }

  if (skippedQuic) notes.push(`跳过 ${skippedQuic} 条“仅拒绝 UDP/443”规则；SSR Plus+ 的经典规则不支持按端口拒绝`);
  if (fallbackSkipped) notes.push('未导入兜底规则；未匹配流量由 SSR Plus+ 的运行模式决定');
  if (skippedDevice) warnings.push(`跳过 ${skippedDevice} 条按设备源 IP 的策略规则；SSR Plus+ 经典模式只支持客户端策略 CSV`);
  if (skippedIp) warnings.push(`跳过 ${skippedIp} 条 IP/GeoIP 规则；SSR Plus+ 的自定义列表只按域名导入`);
  if (skippedPort) warnings.push(`跳过 ${skippedPort} 条按端口/协议的规则`);
  if (skippedKeyword) warnings.push(`跳过 ${skippedKeyword} 条域名关键词规则`);
  if (exactBroadened) notes.push(`SSR Plus+ 的列表按域名后缀匹配，已把 ${exactBroadened} 条精确域名放宽为后缀规则`);
  const groupsByClass = {};
  const listLines = {};
  for (const cls of ['proxy', 'direct', 'reject']) {
    const groups = [];
    const lines = [];
    const seen = new Set();
    for (const [group, set] of classMaps[cls]) {
      const entries = [...set].filter((d) => !seen.has(d));
      for (const d of entries) seen.add(d);
      if (!entries.length) continue;
      groups.push({ name: group, count: entries.length });
      lines.push(`# group: ${sanitizeYamlComment(group)}`);
      lines.push(...entries);
    }
    groupsByClass[cls] = groups;
    listLines[cls] = lines;
  }
  return {
    lines: listLines,
    groupsByClass,
    warnings: [...new Set(warnings)],
    notes: [...new Set(notes)],
    counts: {
      proxy: listLines.proxy.filter((x) => !x.startsWith('#')).length,
      direct: listLines.direct.filter((x) => !x.startsWith('#')).length,
      reject: listLines.reject.filter((x) => !x.startsWith('#')).length,
      skippedQuic, skippedDevice, skippedIp, skippedPort, skippedKeyword, skippedUnsupported,
    },
  };
}

function upsertManagedBlock(file, lines) {
  const block = lines.length
    ? `${SSR_BLOCK_START}\n# managed by smart-proxy; do not edit this block\n${lines.join('\n')}\n${SSR_BLOCK_END}`
    : '';
  let content = readSafe(file);
  const start = content.indexOf(SSR_BLOCK_START);
  const end = content.indexOf(SSR_BLOCK_END);
  if (start >= 0 && end > start) {
    content = content.slice(0, start) + (block ? `${block}\n` : '') + content.slice(end + SSR_BLOCK_END.length + (content[end + SSR_BLOCK_END.length] === '\n' ? 1 : 0));
  } else if (block) {
    content = content.replace(/\s*$/, '') + (content.trim() ? '\n\n' : '') + block + '\n';
  }
  if (!content.endsWith('\n')) content += '\n';
  writeAtomic(file, content, 0o644);
}

export async function importShadowSocksR({ files = SSR_FILES, backupRoot = BACKUP_ROOT } = {}) {
  if (!fs.existsSync('/etc/init.d/shadowsocksr')) throw new Error('ShadowSocksR Plus+ 未安装');
  const model = await buildModel();
  const plan = buildSsrPlan(model);
  const backup = backupFiles('shadowsocksr', [files.proxy, files.direct, files.reject], backupRoot);
  for (const cls of ['proxy', 'direct', 'reject']) {
    ensureDir(path.dirname(files[cls]));
    upsertManagedBlock(files[cls], plan.lines[cls]);
  }
  const meta = {
    ok: true,
    summary: `已写入 SSR Plus+ 列表：代理 ${plan.counts.proxy}、直连 ${plan.counts.direct}、拒绝 ${plan.counts.reject} 个域名条件`,
    warnings: [...new Set([...model.warnings, ...plan.warnings])],
    notes: [...new Set([
      ...plan.notes,
      'SSR Plus+ 不保留多策略分组：分组名称仅作为注释保留，实际按代理/直连/拒绝三类生效',
      '未启用或重启 ShadowSocksR Plus+；规则在下次启动时按列表加载',
    ])],
    counts: plan.counts,
    groups: plan.groupsByClass,
    files: [files.proxy, files.direct, files.reject],
    backupDir: backup.dir,
  };
  writeImportMeta('shadowsocksr', meta);
  return meta;
}

export async function importToEngine(engine) {
  if (engine === 'openclash') return importOpenClash();
  if (engine === 'passwall') return importPasswall();
  if (engine === 'shadowsocksr') return importShadowSocksR();
  if (engine === 'openbox') throw new Error('OpenBox 导入由服务端 apply 流程处理');
  throw new Error(`未知代理引擎：${engine}`);
}

export function engineLabel(engine) {
  return ENGINE_LABELS[engine] || engine;
}
