// Copy the current OpenBox selector policies and their selected nodes into the
// three optional proxy engines.  This module only prepares native configuration
// for those engines; it never enables, starts, or switches them.
//
//   OpenClash    -> native proxy-groups in the active YAML config
//   PassWall     -> managed _shunt / _balancing group nodes
//   ShadowSocksR -> a Clash-format bundle node (proxy groups + current rules)
//
// OpenBox remains the source of truth.  Re-running this module replaces only
// the managed data it previously wrote.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const OPENBOX_CONFIG = '/opt/open-box/etc/config.json';
const BACKUP_ROOT = '/mnt/data/smart-proxy/backups';
const REPORT_DIR = '/mnt/data/smart-proxy/imports';
const OPENCLASH_CONFIG_DIR = '/etc/openclash/config';
const OPENCLASH_CUSTOM = '/etc/openclash/custom';
const PASSWALL_CONFIG = '/etc/config/passwall';
const SSR_CONFIG = '/etc/config/shadowsocksr';
const SSR_YAML = '/etc/ssrplus/clash/openbox-groups.yaml';
const SSR_SECTION = 'obgroups';
const OPENBOX_GROUP_OPT = 'openbox_sync';

function nowIso() { return new Date().toISOString(); }
function stamp() { return nowIso().replace(/[:.]/g, '-'); }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function readSafe(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function writeAtomic(file, content, mode) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.obgroups.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, mode == null ? undefined : { mode });
  fs.renameSync(tmp, file);
  if (mode != null) { try { fs.chmodSync(file, mode); } catch {} }
}
function backupFile(backupDir, source) {
  if (!source || !fs.existsSync(source)) return null;
  ensureDir(backupDir);
  const target = path.join(backupDir, source.replace(/^\/+/, '').replace(/[\\/]+/g, '_'));
  fs.copyFileSync(source, target);
  return target;
}
function exec(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 30000, ...opts });
}
function uci(args) {
  return exec('uci', args, { timeout: 12000 }).trim();
}
function uciGet(key) {
  try { return uci(['-q', 'get', key]); } catch { return ''; }
}
function uciShow(config) {
  try { return uci(['-q', 'show', config]); } catch { return ''; }
}
function cleanValue(value) {
  return String(value ?? '').trim().replace(/^'(.*)'$/s, '$1').replace(/^"(.*)"$/s, '$1');
}

// ---------------------------------------------------------------------------
// OpenBox model
// ---------------------------------------------------------------------------

export function loadOpenBoxGroupModel(configFile = OPENBOX_CONFIG) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (e) {
    throw new Error(`无法读取 OpenBox 配置：${e.message}`);
  }
  const outbounds = Array.isArray(config.outbounds) ? config.outbounds : [];
  const nodes = [];
  const groups = [];
  for (const outbound of outbounds) {
    if (!outbound || !outbound.tag) continue;
    if (outbound.server) {
      nodes.push({
        name: String(outbound.tag),
        type: String(outbound.type || ''),
        server: String(outbound.server || ''),
        port: Number(outbound.server_port) || 0,
      });
      continue;
    }
    if (outbound.type === 'selector' || outbound.type === 'urltest') {
      groups.push({
        name: String(outbound.tag),
        type: String(outbound.type),
        members: Array.isArray(outbound.outbounds) ? outbound.outbounds.map(String) : [],
        default: outbound.default ? String(outbound.default) : '',
        url: outbound.url ? String(outbound.url) : '',
        interval: outbound.interval ? String(outbound.interval) : (outbound.type === 'urltest' ? '300s' : ''),
        tolerance: outbound.tolerance != null ? Number(outbound.tolerance) : (outbound.type === 'urltest' ? 50 : null),
      });
    } else if (outbound.type === 'direct' || outbound.type === 'block') {
      groups.push({
        name: String(outbound.tag),
        type: outbound.type,
        members: [],
        default: '',
        url: '',
        interval: '',
        tolerance: null,
      });
    }
  }
  const byName = new Map(groups.map((g) => [g.name, g]));
  const nodeNames = new Set(nodes.map((n) => n.name));
  const warnings = [];
  for (const group of groups) {
    if (group.type === 'selector' && !group.default) {
      if (group.members.length) group.default = group.members[0];
      else warnings.push(`分组「${group.name}」没有默认节点`);
    }
    for (const member of group.members) {
      if (!nodeNames.has(member) && !byName.has(member)) {
        warnings.push(`分组「${group.name}」引用了不存在的成员：${member}`);
      }
    }
  }
  return { config, nodes, groups, byName, nodeNames, warnings };
}

function openBoxSelection(model, groupName) {
  // Follow selector defaults until a node or direct/block group is reached.
  const seen = new Set();
  let current = groupName;
  while (current) {
    if (seen.has(current)) return { target: null, kind: 'loop', trace: [...seen] };
    seen.add(current);
    const group = model.byName.get(current);
    if (!group) return { target: current, kind: 'node', trace: [...seen] };
    if (group.type === 'direct') return { target: group.name, kind: 'direct', trace: [...seen] };
    if (group.type === 'block') return { target: group.name, kind: 'block', trace: [...seen] };
    if (group.type === 'urltest') return { target: group.name, kind: 'urltest', trace: [...seen] };
    current = group.default || group.members[0] || '';
  }
  return { target: null, kind: 'none', trace: [...seen] };
}

// ---------------------------------------------------------------------------
// Native group definitions
// ---------------------------------------------------------------------------

function orderedMembers(group) {
  const members = [...group.members];
  if (group.default && members.includes(group.default)) {
    return [group.default, ...members.filter((x) => x !== group.default)];
  }
  return members;
}

function openClashGroups(model, proxyNameByPort, warnings) {
  const mappedNode = (nodeName) => {
    const node = model.nodes.find((n) => n.name === nodeName);
    if (!node) return '';
    const proxy = proxyNameByPort.get(String(node.port));
    return proxy?.name || '';
  };
  const groups = [];
  for (const group of model.groups) {
    const clash = { name: group.name, type: 'select', proxies: [] };
    if (group.type === 'direct') {
      clash.proxies = ['DIRECT'];
    } else if (group.type === 'block') {
      clash.proxies = ['REJECT'];
    } else if (group.type === 'urltest') {
      clash.type = 'url-test';
      for (const member of group.members) {
        const name = mappedNode(member);
        if (!name) {
          warnings.push(`OpenClash 未找到节点 ${member}，已跳过「${group.name}」的该成员`);
          continue;
        }
        clash.proxies.push(name);
      }
      clash.url = group.url || 'http://www.gstatic.com/generate_204';
      clash.interval = Math.max(1, parseInt(group.interval, 10) || 300);
      clash.tolerance = Number.isFinite(group.tolerance) ? group.tolerance : 100;
    } else {
      for (const member of orderedMembers(group)) {
        if (model.nodeNames.has(member)) {
          const name = mappedNode(member);
          if (!name) {
            warnings.push(`OpenClash 未找到节点 ${member}，已跳过「${group.name}」的该成员`);
            continue;
          }
          clash.proxies.push(name);
        } else if (model.byName.has(member)) {
          clash.proxies.push(member);
        } else {
          warnings.push(`OpenClash 分组「${group.name}」的成员 ${member} 不在 OpenBox 中，已跳过`);
        }
      }
    }
    if (!clash.proxies.length) {
      warnings.push(`OpenClash 分组「${group.name}」没有可用成员，使用 DIRECT 占位`);
      clash.proxies = ['DIRECT'];
    }
    groups.push(clash);
  }
  return groups;
}

function ssrGroups(model, warnings) {
  const groups = [];
  for (const group of model.groups) {
    const item = { name: group.name, type: 'select', proxies: [] };
    if (group.type === 'direct') {
      item.proxies = ['DIRECT'];
    } else if (group.type === 'block') {
      item.proxies = ['REJECT'];
    } else if (group.type === 'urltest') {
      item.type = 'url-test';
      item.proxies = [...group.members];
      item.url = group.url || 'http://www.gstatic.com/generate_204';
      item.interval = Math.max(1, parseInt(group.interval, 10) || 300);
      item.tolerance = Number.isFinite(group.tolerance) ? group.tolerance : 100;
    } else {
      item.proxies = orderedMembers(group);
      for (const member of item.proxies) {
        if (!model.nodeNames.has(member) && !model.byName.has(member)) {
          warnings.push(`SSR 分组「${group.name}」的成员 ${member} 不在 OpenBox 中`);
        }
      }
    }
    if (!item.proxies.length) {
      warnings.push(`SSR 分组「${group.name}」没有可用成员，使用 DIRECT 占位`);
      item.proxies = ['DIRECT'];
    }
    groups.push(item);
  }
  return groups;
}

function yamlString(value) {
  return JSON.stringify(String(value ?? ''));
}

function groupsYaml(groups) {
  const lines = ['groups:'];
  for (const group of groups) {
    lines.push(`  - name: ${yamlString(group.name)}`);
    lines.push(`    type: ${group.type}`);
    lines.push('    proxies:');
    for (const proxy of group.proxies || []) lines.push(`      - ${yamlString(proxy)}`);
    if (group.type === 'url-test') {
      lines.push(`    url: ${yamlString(group.url || 'http://www.gstatic.com/generate_204')}`);
      lines.push(`    interval: ${Number(group.interval) || 300}`);
      lines.push(`    tolerance: ${Number(group.tolerance) || 100}`);
    }
  }
  return lines.join('\n') + '\n';
}

function managedNamesYaml(names) {
  const lines = ['managedNames:'];
  for (const name of names) lines.push(`  - ${yamlString(name)}`);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// OpenClash
// ---------------------------------------------------------------------------

function openClashConfigPath() {
  // Read the UCI file directly.  Spawning `uci get openclash.*` while the
  // OpenBox panel is watching processes can briefly look like an OpenClash
  // process start.
  let configured = '';
  try {
    const text = fs.readFileSync('/etc/config/openclash', 'utf8');
    const m = /^\s*option\s+config_path\s+'([^']+)'/m.exec(text)
      || /^\s*option\s+config_path\s+"([^"]+)"/m.exec(text)
      || /^\s*option\s+config_path\s+(\S+)/m.exec(text);
    if (m) configured = m[1];
  } catch {}
  if (configured && fs.existsSync(configured)) return configured;
  for (const name of fs.readdirSync(OPENCLASH_CONFIG_DIR)) {
    if (/\.(ya?ml|conf)$/i.test(name)) return path.join(OPENCLASH_CONFIG_DIR, name);
  }
  return '';
}

function openClashProxies(configPath) {
  const ruby = String.raw`
require 'yaml'
doc = YAML.load_file(ENV['OB_CFG'], aliases: true) || {}
(doc['proxies'] || []).each do |p|
  next unless p.is_a?(Hash)
  next if p['name'].to_s.include?('官网')
  puts [p['name'], p['port'], p['type']].join("\t")
end
`;
  const out = exec('ruby', ['-ryaml', '-e', ruby], { env: { ...process.env, OB_CFG: configPath } });
  const byPort = new Map();
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, port, type] = line.split('\t');
    if (!name || !port) continue;
    if (!byPort.has(String(port))) byPort.set(String(port), { name, type: type || '' });
  }
  return byPort;
}

function openClashMerge(configPath, fragmentPath) {
  const ruby = String.raw`
require 'yaml'
cfg_path = ENV['OB_CFG']
frag_path = ENV['OB_FRAG']
doc = YAML.load_file(cfg_path, aliases: true) || {}
frag = YAML.load_file(frag_path, aliases: true) || {}
managed = (frag['managedNames'] || []).map(&:to_s)
groups = doc['proxy-groups'].is_a?(Array) ? doc['proxy-groups'] : []
groups = groups.reject { |g| g.is_a?(Hash) && managed.include?(g['name'].to_s) }
incoming = frag['groups'].is_a?(Array) ? frag['groups'] : []
doc['proxy-groups'] = groups + incoming
tmp = "#{cfg_path}.obgroups.tmp"
File.open(tmp, 'w') { |f| YAML.dump(doc, f) }
File.rename(tmp, cfg_path)
puts "groups=#{doc['proxy-groups'].size} added=#{incoming.size}"
`;
  return exec('ruby', ['-ryaml', '-e', ruby], {
    env: { ...process.env, OB_CFG: configPath, OB_FRAG: fragmentPath },
  });
}

export function syncOpenClashGroups({ backupDir = '', model = null } = {}) {
  if (!fs.existsSync('/etc/init.d/openclash')) {
    return { engine: 'openclash', ok: false, skipped: true, warnings: ['OpenClash 未安装'] };
  }
  const configPath = openClashConfigPath();
  if (!configPath || !fs.existsSync(configPath)) {
    return { engine: 'openclash', ok: false, skipped: true, warnings: ['OpenClash 没有可用的当前配置文件'] };
  }
  const warnings = [];
  const m = model || loadOpenBoxGroupModel();
  warnings.push(...m.warnings);
  const proxyByPort = openClashProxies(configPath);
  const groups = openClashGroups(m, proxyByPort, warnings);
  const names = m.groups.map((g) => g.name);
  const fragment = managedNamesYaml(names) + groupsYaml(groups);
  const tmp = `/tmp/openbox-groups-openclash-${process.pid}.yaml`;
  fs.writeFileSync(tmp, fragment, { mode: 0o600 });
  try {
    backupFile(backupDir, configPath);
    const out = openClashMerge(configPath, tmp);
    return {
      engine: 'openclash', ok: true, backupDir,
      file: configPath, groups: groups.length,
      summary: `已写入 OpenClash：${groups.length} 个 OpenBox 分组/选点`,
      warnings: [...new Set(warnings.filter(Boolean))],
      detail: out.trim(),
    };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// ---------------------------------------------------------------------------
// PassWall
// ---------------------------------------------------------------------------

function passwallModel() {
  const sections = new Map();
  const lines = uciShow('passwall').split(/\r?\n/);
  for (const line of lines) {
    let m = /^passwall\.([A-Za-z0-9_]+)=(.+)$/.exec(line.trim());
    if (m) {
      sections.set(m[1], { type: cleanValue(m[2]), options: {} });
      continue;
    }
    m = /^passwall\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) {
      if (!sections.has(m[1])) sections.set(m[1], { type: '', options: {} });
      sections.get(m[1]).options[m[2]] = cleanValue(m[3]);
    }
  }
  const nodes = new Map();
  for (const [id, section] of sections) {
    if (section.type !== 'nodes') continue;
    const protocol = section.options.protocol || '';
    if (['_shunt', '_balancing', '_iface'].includes(protocol)) continue;
    const port = String(section.options.port || section.options.server_port || '');
    if (port) nodes.set(port, { id, name: section.options.remarks || id, section });
  }
  return { sections, nodes };
}

function passwallGroupId(name, kind) {
  const slug = crypto.createHash('sha1').update(`${kind}:${name}`).digest('hex').slice(0, 8);
  return `obgrp_${slug}`;
}

function resolvePasswallTarget(model, group, passwallNodes, groupTargets, seen = new Set()) {
  if (group.type === 'direct') return '_direct';
  if (group.type === 'block') return '_blackhole';
  if (group.type === 'urltest') return groupTargets.get(group.name) || 'nil';
  if (seen.has(group.name)) return 'nil';
  seen.add(group.name);
  const chosen = group.default || group.members[0] || '';
  if (passwallNodes.has(chosen)) return passwallNodes.get(chosen).id;
  const next = model.byName.get(chosen);
  if (next) {
    if (next.type === 'direct') return '_direct';
    if (next.type === 'block') return '_blackhole';
    if (next.type === 'urltest') return groupTargets.get(next.name) || 'nil';
    return resolvePasswallTarget(model, next, passwallNodes, groupTargets, seen);
  }
  // A missing node (for example AnyTLS unsupported by this PassWall) falls
  // back to the first available member in the same group.
  for (const member of group.members) {
    if (passwallNodes.has(member)) return passwallNodes.get(member).id;
    const fallback = model.byName.get(member);
    if (fallback) {
      const target = resolvePasswallTarget(model, fallback, passwallNodes, groupTargets, seen);
      if (target && target !== 'nil') return target;
    }
  }
  return 'nil';
}

function passwallSet(section, key, value) {
  uci(['-q', 'set', `passwall.${section}.${key}=${value}`]);
}
function passwallAddList(section, key, value) {
  uci(['-q', 'add_list', `passwall.${section}.${key}=${value}`]);
}

export function syncPasswallGroups({ backupDir = '', model = null } = {}) {
  if (!fs.existsSync('/etc/init.d/passwall') || !fs.existsSync(PASSWALL_CONFIG)) {
    return { engine: 'passwall', ok: false, skipped: true, warnings: ['PassWall 未安装或配置不存在'] };
  }
  if (!fs.existsSync('/usr/share/passwall/api.lua') && !fs.existsSync('/usr/lib/lua/luci/passwall/api.lua')) {
    // Installed check is intentionally permissive; this only avoids writing
    // into an unrelated UCI config on a system without PassWall.
  }
  const warnings = [];
  const m = model || loadOpenBoxGroupModel();
  warnings.push(...m.warnings);
  const current = passwallModel();
  const passwallNodes = current.nodes;
  if (!passwallNodes.size) {
    return { engine: 'passwall', ok: false, skipped: true, warnings: ['PassWall 没有可用节点，无法建立分组'] };
  }
  const passwallNodesByName = new Map();
  for (const node of m.nodes) {
    const pw = passwallNodes.get(String(node.port));
    if (pw) passwallNodesByName.set(node.name, pw);
  }
  const allNodeIds = [...passwallNodes.values()].map((n) => n.id);
  const groupTargets = new Map();
  for (const group of m.groups) groupTargets.set(group.name, passwallGroupId(group.name, group.type));
  const oldManaged = [];
  for (const [id, section] of current.sections) {
    if (section.type === 'nodes' && section.options[OPENBOX_GROUP_OPT] === '1') oldManaged.push(id);
  }
  // Refuse to overwrite unrelated sections with an ID we would manage.
  for (const group of m.groups) {
    const id = passwallGroupId(group.name, group.type);
    const existing = current.sections.get(id);
    if (existing && existing.options[OPENBOX_GROUP_OPT] !== '1') {
      throw new Error(`PassWall 已存在非托管同名 section：${id}`);
    }
  }
  backupFile(backupDir, PASSWALL_CONFIG);
  for (const id of oldManaged) {
    try { uci(['-q', 'delete', `passwall.${id}`]); } catch {}
  }
  for (const group of m.groups) {
    const id = passwallGroupId(group.name, group.type);
    const isBalancing = group.type === 'urltest';
    uci(['-q', 'set', `passwall.${id}=nodes`]);
    passwallSet(id, 'remarks', group.name);
    passwallSet(id, 'type', 'Xray');
    passwallSet(id, 'protocol', isBalancing ? '_balancing' : '_shunt');
    passwallSet(id, OPENBOX_GROUP_OPT, '1');
    passwallSet(id, 'openbox_group_name', group.name);
    passwallSet(id, 'openbox_group_type', group.type);
    passwallSet(id, 'openbox_default', group.default || '');
    for (const member of group.members) passwallAddList(id, 'openbox_members', member);
    if (isBalancing) {
      passwallSet(id, 'balancingStrategy', 'leastPing');
      passwallSet(id, 'probeUrl', group.url || 'http://www.gstatic.com/generate_204');
      passwallSet(id, 'probeInterval', '5m');
      for (const nodeId of allNodeIds) passwallAddList(id, 'balancing_node', nodeId);
    } else {
      passwallSet(id, 'domainStrategy', 'IPOnDemand');
      passwallSet(id, 'domainMatcher', 'hybrid');
      if (group.default && m.nodeNames.has(group.default)) {
        const selectedNode = m.nodes.find((n) => n.name === group.default);
        if (selectedNode && !passwallNodes.has(String(selectedNode.port))) {
          warnings.push(`PassWall 不支持默认节点「${group.default}」，「${group.name}」改用首个可用成员`);
        }
      }
      const target = resolvePasswallTarget(m, group, passwallNodesByName, groupTargets);
      passwallSet(id, 'default_node', target || 'nil');
    }
  }
  uci(['-q', 'commit', 'passwall']);
  return {
    engine: 'passwall', ok: true, backupDir,
    file: PASSWALL_CONFIG, groups: m.groups.length,
    summary: `已写入 PassWall：${m.groups.length} 个分组节点/选点`,
    warnings: [...new Set(warnings.filter(Boolean))],
  };
}

// ---------------------------------------------------------------------------
// ShadowSocksR Plus+
// ---------------------------------------------------------------------------

function simpleClashRules(model, warnings) {
  const out = [];
  const seen = new Set();
  const groupNames = new Set(model.groups.map((g) => g.name));
  const add = (line) => {
    if (!line || seen.has(line)) return;
    seen.add(line);
    out.push(line);
  };
  const targetOf = (rule) => {
    if (rule.action === 'reject') return '拒绝';
    const outbound = String(rule.outbound || '');
    if (!outbound) return '';
    if (outbound === '直连') return '直连';
    if (outbound === '拒绝') return '拒绝';
    if (groupNames.has(outbound) || model.nodeNames.has(outbound)) return outbound;
    return '';
  };
  const skip = (rule) => rule.invert || rule.type === 'logical'
    || rule.action === 'sniff' || rule.action === 'hijack-dns'
    || rule.port || rule.network || rule.source_ip_cidr || rule.domain_regex;
  for (const rule of model.config.route?.rules || []) {
    if (!rule || skip(rule)) continue;
    const target = targetOf(rule);
    if (!target) continue;
    const addRule = (line) => add(line);
    for (const d of rule.domain || []) addRule(`DOMAIN,${d},${target}`);
    for (const d of rule.domain_suffix || []) addRule(`DOMAIN-SUFFIX,${d},${target}`);
    for (const d of rule.domain_keyword || []) addRule(`DOMAIN-KEYWORD,${d},${target}`);
    for (const c of rule.ip_cidr || []) {
      if (String(c).includes(':')) addRule(`IP-CIDR6,${c},${target},no-resolve`);
      else addRule(`IP-CIDR,${c},${target},no-resolve`);
    }
    for (const tag of rule.rule_set || []) {
      const t = String(tag);
      if (!t.startsWith('geosite-') && !t.startsWith('geoip-')) continue;
      if (t.includes('@')) {
        warnings.push(`SSR 规则集 ${t} 含属性后缀，已跳过`);
        continue;
      }
      if (t.startsWith('geosite-')) addRule(`GEOSITE,${t.slice('geosite-'.length)},${target}`);
      else addRule(`GEOIP,${t.slice('geoip-'.length)},${target},no-resolve`);
    }
  }
  add('MATCH,其他');
  return out;
}

function ssrRulesYaml(rules) {
  const lines = ['rules:'];
  for (const rule of rules) lines.push(`  - ${yamlString(rule)}`);
  return lines.join('\n') + '\n';
}

function ssrBuildYaml(sourceYaml, fragmentYaml, outputYaml) {
  const ruby = String.raw`
require 'yaml'
source_path = ENV['OB_SRC']
fragment_path = ENV['OB_FRAG']
output_path = ENV['OB_OUT']
doc = YAML.load_file(source_path, aliases: true) || {}
frag = YAML.load_file(fragment_path, aliases: true) || {}
port_names = frag['portNameMap'].is_a?(Hash) ? frag['portNameMap'] : {}
proxies = []
(doc['proxies'] || []).each do |p|
  next unless p.is_a?(Hash)
  next if p['name'].to_s.include?('官网')
  name = port_names[p['port'].to_s]
  next unless name
  q = p.dup
  q['name'] = name
  proxies << q
end
result = {
  'mode' => 'rule',
  'log-level' => 'warning',
  'proxies' => proxies,
  'proxy-groups' => frag['proxyGroups'] || [],
  'rules' => frag['rules'] || []
}
File.write(output_path, YAML.dump(result))
puts "proxies=#{proxies.size} groups=#{result['proxy-groups'].size} rules=#{result['rules'].size}"
`;
  return exec('ruby', ['-ryaml', '-e', ruby], {
    env: { ...process.env, OB_SRC: sourceYaml, OB_FRAG: fragmentYaml, OB_OUT: outputYaml },
  });
}

export function syncShadowSocksRGroups({ backupDir = '', model = null } = {}) {
  if (!fs.existsSync('/etc/init.d/shadowsocksr') || !fs.existsSync(SSR_CONFIG)) {
    return { engine: 'shadowsocksr', ok: false, skipped: true, warnings: ['ShadowSocksR Plus+ 未安装或配置不存在'] };
  }
  const warnings = [];
  const m = model || loadOpenBoxGroupModel();
  warnings.push(...m.warnings);
  const configPath = openClashConfigPath();
  if (!configPath || !fs.existsSync(configPath)) {
    return { engine: 'shadowsocksr', ok: false, skipped: true, warnings: ['缺少可用的 OpenClash YAML，作为 SSR 节点代理定义来源'] };
  }
  const groups = ssrGroups(m, warnings);
  const rules = simpleClashRules(m, warnings);
  const fragment = [
    'portNameMap:',
    ...m.nodes.map((node) => `  ${yamlString(String(node.port))}: ${yamlString(node.name)}`),
    'proxyGroups:',
    groupsYaml(groups).replace(/^groups:\n/, ''),
    ssrRulesYaml(rules),
  ].join('\n');
  const tmp = `/tmp/openbox-groups-ssr-${process.pid}.yaml`;
  const tmpOut = `/tmp/openbox-groups-ssr-${process.pid}.out.yaml`;
  fs.writeFileSync(tmp, fragment, { mode: 0o600 });
  try {
    backupFile(backupDir, SSR_CONFIG);
    backupFile(backupDir, SSR_YAML);
    ensureDir(path.dirname(SSR_YAML));
    const detail = ssrBuildYaml(configPath, tmp, SSR_YAML);
    exec('/usr/bin/lua', ['/usr/share/shadowsocksr/clash_yaml.lua', 'validate', SSR_YAML]);
    // Reuse the existing managed node if present; otherwise create one.
    const current = uciShow('shadowsocksr').split(/\r?\n/);
    const managed = [];
    for (const line of current) {
      const x = /^shadowsocksr\.([A-Za-z0-9_]+)\.openbox_sync='1'$/.exec(line.trim());
      if (x) managed.push(x[1]);
    }
    const existing = current.some((line) => line.trim() === `shadowsocksr.${SSR_SECTION}=servers`);
    if (existing && !managed.includes(SSR_SECTION)) {
      throw new Error(`ShadowSocksR 已存在非托管同名节点 section：${SSR_SECTION}`);
    }
    for (const id of managed) {
      try { uci(['-q', 'delete', `shadowsocksr.${id}`]); } catch {}
    }
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}=servers`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.alias=OpenBox 分组策略`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.type=clash`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.clash_path=${SSR_YAML}`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.clash_user_agent=clash`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.server=127.0.0.1`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.server_port=0`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.switch_enable=1`]);
    uci(['-q', 'set', `shadowsocksr.${SSR_SECTION}.openbox_sync=1`]);
    uci(['-q', 'commit', 'shadowsocksr']);
    return {
      engine: 'shadowsocksr', ok: true, backupDir,
      file: SSR_CONFIG, yaml: SSR_YAML, groups: groups.length,
      rules: rules.length,
      summary: `已写入 SSR：OpenBox 分组策略节点（${groups.length} 个分组、${rules.length} 条规则）`,
      warnings: [...new Set(warnings.filter(Boolean))],
      detail: detail.trim(),
    };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.unlinkSync(tmpOut); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------

export function syncAllOpenBoxGroups({ backupDir = '', model = null } = {}) {
  const at = nowIso();
  const stampValue = stamp();
  const dir = backupDir || path.join(BACKUP_ROOT, `openbox-groups-${stampValue}`);
  ensureDir(dir);
  const m = model || loadOpenBoxGroupModel();
  backupFile(dir, OPENBOX_CONFIG);
  const engines = [];
  for (const fn of [syncOpenClashGroups, syncPasswallGroups, syncShadowSocksRGroups]) {
    try {
      engines.push(fn({ backupDir: dir, model: m }));
    } catch (e) {
      engines.push({ engine: fn.name, ok: false, error: e.message, warnings: [e.message] });
    }
  }
  const report = {
    at, backupDir: dir, engine: 'openbox',
    source: OPENBOX_CONFIG,
    groups: m.groups.map((g) => ({ name: g.name, type: g.type, default: g.default, members: g.members })),
    nodeCount: m.nodes.length,
    engines,
    ok: engines.every((x) => x.ok || x.skipped),
    summary: engines.filter((x) => x.ok).map((x) => x.summary).join('；'),
    warnings: [...new Set([...m.warnings, ...engines.flatMap((x) => x.warnings || [])].filter(Boolean))],
  };
  ensureDir(REPORT_DIR);
  writeAtomic(path.join(REPORT_DIR, 'openbox-groups.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}
