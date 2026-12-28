'use strict';

const { run } = require('./common');

const BUILTIN_APPS = [
  {
    id: 'istore', name: 'iStore / LuCI', group: 'iStore', desc: '路由器后台与应用商店',
    url: 'http://192.168.1.254/cgi-bin/luci/admin/store',
    internalUrl: 'http://192.168.1.254/',
    pkg: 'luci-app-store', ports: [80, 443], procs: ['uhttpd']
  },
  {
    id: 'lucky', name: 'Lucky', group: 'iStore', desc: 'DDNS / 证书 / 反向代理面板',
    url: 'http://192.168.1.254:16601/', internalUrl: 'http://192.168.1.254:16601/',
    pkg: 'lucky', ports: [16601], procs: ['lucky']
  },
  {
    id: 'ddns-go', name: 'DDNS-GO', group: 'iStore', desc: '开源 DDNS 面板（备用）',
    url: 'http://192.168.1.254:9876/', internalUrl: 'http://192.168.1.254:9876/',
    pkg: 'ddns-go', ports: [9876], procs: ['ddns-go']
  },
  {
    id: 'tailscale', name: 'Tailscale', group: 'iStore', desc: '私有访问与子网路由',
    url: 'https://login.tailscale.com/admin/machines', internalUrl: null,
    pkg: 'tailscale', ports: [], procs: ['tailscaled']
  },
  {
    id: 'cloudflared', name: 'Cloudflare Tunnel', group: 'iStore', desc: 'IPv4 兜底通道',
    url: 'https://one.dash.cloudflare.com/', internalUrl: null,
    pkg: 'cloudflared', ports: [], procs: ['cloudflared']
  },
  {
    id: 'openlist', name: 'OpenList', group: 'iStore', desc: '文件 / WebDAV 服务（待启用）',
    url: 'http://192.168.1.254:5244/', internalUrl: 'http://192.168.1.254:5244/',
    pkg: 'openlist', ports: [5244], procs: ['openlist']
  },
  {
    id: 'frps', name: 'FRP Server', group: 'iStore', desc: '未配置公网 IPv4 VPS，暂不可用',
    url: null, internalUrl: null, pkg: 'frps', ports: [7000], procs: ['frps']
  },
  {
    id: 'samba', name: 'Samba', group: 'iStore', desc: '局域网共享（启用前请关闭 guest）',
    url: null, internalUrl: null, pkg: 'samba36-server', ports: [445], procs: ['smbd']
  },
  {
    id: 'alist', name: 'AList', group: 'NAS', desc: '文件列表 / WebDAV（与 OpenList 二选一）',
    url: 'http://192.168.1.254:5244/', internalUrl: 'http://192.168.1.254:5244/',
    pkg: 'alist', ports: [5244], procs: ['alist']
  },
  {
    id: 'qbittorrent', name: 'qBittorrent', group: 'NAS', desc: 'BT/PT 下载 WebUI',
    url: 'http://192.168.1.254:8080/', internalUrl: 'http://192.168.1.254:8080/',
    pkg: 'qBittorrent-EE', ports: [8080], procs: ['qbittorrent', 'qbittorrent-nox']
  },
  {
    id: 'transmission', name: 'Transmission', group: 'NAS', desc: 'Transmission Web 管理',
    url: 'http://192.168.1.254:9091/transmission/web/',
    internalUrl: 'http://192.168.1.254:9091/transmission/web/',
    pkg: 'transmission-daemon', ports: [9091], procs: ['transmission-daemon']
  },
  {
    id: 'homeassistant', name: 'Home Assistant', group: 'NAS', desc: '家庭自动化（Docker 应用）',
    url: 'http://192.168.1.254:8123/', internalUrl: 'http://192.168.1.254:8123/',
    pkg: 'app-meta-homeassistant', ports: [8123], procs: ['homeassistant']
  },
  {
    id: 'portainer', name: 'Portainer容器管理面板', group: '本机管理', desc: '容器管理面板',
    url: 'https://192.168.1.254:9443/', internalUrl: 'https://192.168.1.254:9443/',
    pkg: null, ports: [9443, 8000], procs: ['portainer']
  },
  {
    id: 'openbox', name: 'OpenBox', group: '本机管理', desc: '代理 / 分流面板',
    url: 'http://192.168.1.254:3036/', internalUrl: null,
    pkg: null, ports: [3036], procs: ['openbox-panel']
  },
  {
    id: 'dsh', name: 'DSH Web', group: '本机管理', desc: 'DeepSeek Harness',
    url: 'http://192.168.1.254:3210/', internalUrl: null,
    pkg: null, ports: [3210], procs: ['run-web.sh', 'dsh-web']
  }
];

function listeningMap() {
  const map = new Map();
  const r = run('netstat', ['-lntp'], 5000);
  if (!r.ok) return map;
  for (const line of r.out.split('\n')) {
    if (!/\bLISTEN\b/.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const local = parts[3];
    const port = local.slice(local.lastIndexOf(':') + 1);
    if (!/^\d+$/.test(port)) continue;
    map.set(port, parts[6] || '');
  }
  return map;
}

function installedVersions() {
  const map = new Map();
  const r = run('opkg', ['list-installed'], 12000);
  if (!r.ok) return map;
  for (const line of r.out.split('\n')) {
    const m = line.match(/^(\S+)\s+-\s+(\S+)/);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

function normalizeCustomApp(app) {
  if (!app || !app.name) return null;
  const ports = Array.isArray(app.ports)
    ? app.ports.map(Number).filter(p => Number.isInteger(p) && p > 0 && p < 65536)
    : [];
  return {
    id: String(app.id || ''),
    name: String(app.name),
    group: String(app.group || '自定义'),
    desc: String(app.desc || '自定义应用/服务'),
    url: app.url ? String(app.url) : null,
    internalUrl: app.internalUrl ? String(app.internalUrl) : (app.url ? String(app.url) : null),
    pkg: app.pkg ? String(app.pkg) : null,
    ports,
    procs: [],
    custom: true,
    source: app.source ? String(app.source) : null,
    cfHostname: app.cfHostname ? String(app.cfHostname) : null,
    cfService: app.cfService ? String(app.cfService) : null,
    cfPath: app.cfPath ? String(app.cfPath) : null,
    cfTunnel: app.cfTunnel ? String(app.cfTunnel) : null
  };
}

function allApps(state) {
  const custom = (state.customApps || []).map(normalizeCustomApp).filter(Boolean);
  const versions = installedVersions();
  const ports = listeningMap();
  const ps = run('ps', [], 5000);
  const psLower = (ps.out || '').toLowerCase();

  const withStatus = (def, customFlag) => {
    const portUp = (def.ports || []).some(p => ports.has(String(p)));
    const procUp = (def.procs || []).some(p => psLower.includes(String(p).toLowerCase()));
    return {
      ...def,
      custom: customFlag,
      installed: customFlag ? true : (def.pkg ? versions.has(def.pkg) : true),
      version: def.pkg ? (versions.get(def.pkg) || null) : null,
      running: portUp || procUp || (customFlag && !def.ports.length && !def.procs.length ? null : false)
    };
  };

  return [...BUILTIN_APPS.map(a => withStatus(a, false)), ...custom.map(a => withStatus(a, true))];
}

function listeningServices() {
  const map = new Map();
  const r = run('netstat', ['-lntp'], 5000);
  if (!r.ok) return [];
  for (const line of r.out.split('\n')) {
    if (!/\bLISTEN\b/.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 7) continue;
    const local = parts[3];
    const idx = local.lastIndexOf(':');
    if (idx < 0) continue;
    const port = local.slice(idx + 1);
    if (!/^\d+$/.test(port)) continue;
    const bind = local.slice(0, idx);
    const proc = parts[6] || '';
    const key = port;
    if (!map.has(key)) map.set(key, { port: Number(port), binds: [], process: proc });
    const entry = map.get(key);
    if (!entry.binds.includes(bind)) entry.binds.push(bind);
  }
  return [...map.values()].sort((a, b) => a.port - b.port);
}

module.exports = { BUILTIN_APPS, allApps, normalizeCustomApp, listeningServices, listeningMap, installedVersions };
