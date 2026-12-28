import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_WORKSPACE_ID = 'panel';

// 把 config.workspaces 规范化成 [{id, name, path}]。
// 目录不存在会自动创建；realpath 结果才是真正的沙箱根，
// 这样符号链接、.. 之类在比较时就已经被消解掉。
export function normalizeWorkspaces(config) {
  const raw = Array.isArray(config.workspaces) && config.workspaces.length
    ? config.workspaces
    : [{ id: DEFAULT_WORKSPACE_ID, name: '面板工作区', path: config.workspaceDir }];

  const home = config.home || process.cwd();
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id)) continue;
    if (list.some((w) => w.id === id)) continue;
    const dir = path.resolve(home, String(item.path || ''));
    let real;
    try {
      fs.mkdirSync(dir, { recursive: true });
      real = fs.realpathSync(dir);
    } catch {
      continue;
    }
    list.push({ id, name: String(item.name || id).slice(0, 60), path: real });
  }

  if (list.length === 0) {
    list.push({
      id: DEFAULT_WORKSPACE_ID,
      name: '面板工作区',
      path: fs.realpathSync(config.workspaceDir),
    });
  }
  return list;
}

export function findWorkspace(config, id) {
  const list = normalizeWorkspaces(config);
  const wanted = String(id || '').trim();
  return (wanted && list.find((w) => w.id === wanted)) || list[0];
}

export function workspaceRootFor(config, id) {
  return findWorkspace(config, id).path;
}
