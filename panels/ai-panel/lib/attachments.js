import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const ALLOWED_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.pdf', '.txt', '.md', '.csv', '.json', '.log',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.gz', '.tar',
]);

export const TEXT_EXT = new Set([
  '.txt', '.md', '.csv', '.json', '.log', '.js', '.mjs', '.cjs',
  '.sh', '.py', '.ts', '.yml', '.yaml', '.ini', '.conf', '.xml', '.html', '.css',
]);

export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
export const OFFICE_EXT = new Set(['.docx', '.xlsx', '.pptx']);

export function safeName(input) {
  const base = path.basename(String(input || 'file')).replace(/[\u0000-\u001f/\\]/g, '_');
  const trimmed = base.trim().slice(-120) || 'file';
  return trimmed;
}

export function uploadsDir(workspaceDir) {
  const dir = path.join(workspaceDir, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 把一个请求体流式写到磁盘。不 Buffer.concat，内存里只过一个 chunk。
export function saveUploadStream(req, workspaceDir, originalName, { maxBytes }) {
  const name = safeName(originalName);
  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    const err = new Error(`不支持的文件类型：${ext || '(无扩展名)'}`);
    err.statusCode = 400;
    return Promise.reject(err);
  }
  const id = crypto.randomBytes(8).toString('hex');
  const dir = uploadsDir(workspaceDir);
  const finalName = `${id}__${name}`;
  const target = path.join(dir, finalName);

  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(target);
    let size = 0;
    let failed = false;

    const cleanup = (err) => {
      if (failed) return;
      failed = true;
      out.destroy();
      fs.promises.unlink(target).catch(() => {});
      reject(err);
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error(`文件超过上限 ${maxBytes} 字节`);
        err.statusCode = 413;
        cleanup(err);
        req.destroy();
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (failed) return;
      out.end(() => {
        resolve({
          id, name, ext, size,
          stored: finalName,
          mime: String(req.headers['content-type'] || 'application/octet-stream'),
        });
      });
    });
    req.on('error', cleanup);
    req.on('aborted', () => cleanup(new Error('上传中断')));
  });
}

// 按 id 找回已上传文件（id 前缀法，无需数据库）
export async function findUpload(workspaceDir, id) {
  if (!/^[0-9a-f]{16}$/.test(String(id || ''))) return null;
  const dir = uploadsDir(workspaceDir);
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return null;
  }
  const hit = names.find((n) => n.startsWith(`${id}__`));
  if (!hit) return null;
  const full = path.join(dir, hit);
  const stat = await fsp.stat(full);
  if (!stat.isFile()) return null;
  return {
    id,
    name: hit.slice(id.length + 2),
    ext: path.extname(hit).toLowerCase(),
    size: stat.size,
    path: full,
  };
}
