import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function listArtifacts(workspaceDir, { limit = 1000, maxDepth = 8 } = {}) {
  const root = fs.realpathSync(workspaceDir);
  const entries = [];

  async function walk(dir, relativeDir, depth) {
    if (entries.length >= limit || depth > maxDepth) return;
    let children;
    try {
      children = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (entries.length >= limit) break;
      const full = path.join(dir, child.name);
      const relative = relativeDir ? `${relativeDir}/${child.name}` : child.name;
      let stat;
      try {
        stat = await fsPromises.lstat(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        entries.push({
          path: relative,
          name: child.name,
          type: 'dir',
          size: null,
          mtime: stat.mtime.toISOString(),
        });
        await walk(full, relative, depth + 1);
      } else if (stat.isFile()) {
        entries.push({
          path: relative,
          name: child.name,
          type: 'file',
          size: stat.size,
          mtime: stat.mtime.toISOString(),
        });
      }
    }
  }

  await walk(root, '', 0);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return {
    root,
    entries,
    truncated: entries.length >= limit,
  };
}

export async function resolveArtifact(workspaceDir, inputPath) {
  const root = fs.realpathSync(workspaceDir);
  const raw = String(inputPath ?? '').trim();
  if (!raw) throw new Error('path 不能为空');
  const target = path.resolve(root, raw);
  if (!inside(root, target)) throw new Error('文件必须位于工作区内');
  let real;
  try {
    real = await fsPromises.realpath(target);
  } catch {
    throw new Error('文件不存在');
  }
  if (!inside(root, real)) throw new Error('符号链接指向工作区外，已拒绝');
  const stat = await fsPromises.stat(real);
  if (!stat.isFile()) throw new Error('目标不是文件');
  return {
    root,
    target: real,
    relative: path.relative(root, real).split(path.sep).join('/'),
    stat,
  };
}
