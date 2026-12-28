import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { decodeBody, fetchUrl, stripHtml, decodeEntities } from './web.js';
import { createRouterTools } from './router-tools.js';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_LIST_ENTRIES = 500;

function toolError(message) {
  return new Error(message);
}

function workspaceRoot(config, override) {
  return fs.realpathSync(override || config.workspaceDir);
}

function ensureInside(config, inputPath, override) {
  const root = workspaceRoot(config, override);
  const raw = inputPath === undefined || inputPath === null || inputPath === '' ? '.' : String(inputPath);
  const target = path.resolve(root, raw);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw toolError('路径必须位于工作区内');
  }
  let current = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      break;
    }
    if (stat.isSymbolicLink()) {
      let real;
      try {
        real = fs.realpathSync(current);
      } catch {
        throw toolError('工作区内存在失效的符号链接');
      }
      const relReal = path.relative(root, real);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw toolError('符号链接指向工作区外，已拒绝');
      }
    }
  }
  return { root, target };
}

function displayPath(root, target) {
  const rel = path.relative(root, target);
  return rel || '.';
}

function parseXmlItem(item) {
  const title = /<title>([\s\S]*?)<\/title>/i.exec(item)?.[1] || '';
  const link = /<link>([\s\S]*?)<\/link>/i.exec(item)?.[1] || '';
  const description = /<description>([\s\S]*?)<\/description>/i.exec(item)?.[1] || '';
  const clean = (value) => stripHtml(decodeEntities(String(value).replace(/<!\[CDATA\[|\]\]>/g, ''))).replace(/\s+/g, ' ').trim();
  return { title: clean(title), url: decodeEntities(String(link).trim()), snippet: clean(description) };
}

function getText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return value;
  return String(value);
}

function getInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function createBuiltinTools(config) {
  return [
    {
      name: 'web_search',
      description: '用必应搜索公开网页，返回标题、链接和摘要。适合需要最新信息或不确定网址时使用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          count: { type: 'integer', description: '返回结果数量，1-10，默认 8', minimum: 1, maximum: 10 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const query = getText(args.query).trim();
        if (!query) throw toolError('query 不能为空');
        const count = Math.max(1, Math.min(10, getInt(args.count, 8)));
        const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&format=rss`;
        const response = await fetchUrl(url, {
          allowPrivate: config.web.allowPrivate,
          maxBytes: 2 * 1024 * 1024,
          timeoutMs: 20000,
          signal: ctx.signal,
        });
        if (response.status >= 400) throw toolError(`搜索请求返回 HTTP ${response.status}`);
        const text = decodeBody(response.body, response.headers['content-type']).replace(/<!\[CDATA\[|\]\]>/g, '');
        const items = [...text.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((match) => parseXmlItem(match[1]));
        const results = items.filter((item) => item.title && item.url).slice(0, count);
        return {
          query,
          source: 'bing-rss',
          finalUrl: response.finalUrl,
          results,
          ...(results.length === 0 ? { message: '没有取到搜索结果，可能需要换一个关键词。' } : {}),
        };
      },
    },
    {
      name: 'web_fetch',
      description: '抓取一个公开 HTTP(S) 网页/文本接口并返回可读文本。不能访问 loopback 或内网地址。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要抓取的完整 URL' },
          max_chars: { type: 'integer', description: '最多返回的文本字符数，默认使用面板设置', minimum: 500, maximum: 50000 },
        },
        required: ['url'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const url = getText(args.url).trim();
        if (!url) throw toolError('url 不能为空');
        const maxChars = Math.max(500, Math.min(50000, getInt(args.max_chars, config.web.maxChars)));
        const response = await fetchUrl(url, {
          allowPrivate: config.web.allowPrivate,
          maxBytes: 5 * 1024 * 1024,
          timeoutMs: 20000,
          signal: ctx.signal,
        });
        if (response.status >= 400) throw toolError(`网页返回 HTTP ${response.status}`);
        const contentType = String(response.headers['content-type'] || '');
        let text = decodeBody(response.body, contentType);
        if (contentType.toLowerCase().includes('text/html') || /<html[\s>]/i.test(text.slice(0, 500))) {
          text = stripHtml(text);
        }
        const truncated = text.length > maxChars || Boolean(response.truncated);
        return {
          url,
          finalUrl: response.finalUrl,
          status: response.status,
          contentType,
          truncated,
          text: text.slice(0, maxChars),
        };
      },
    },
    {
      name: 'list_files',
      description: '列出面板工作区中的文件和目录。路径相对于工作区。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作区内的目录路径，默认工作区根目录' },
        },
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const { root, target } = ensureInside(config, args.path, ctx.workspaceDir);
        const stat = await fsPromises.lstat(target);
        if (!stat.isDirectory()) throw toolError('目标不是目录');
        const entries = await fsPromises.readdir(target, { withFileTypes: true });
        const result = [];
        for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
          const full = path.join(target, entry.name);
          let info = null;
          try {
            info = await fsPromises.lstat(full);
          } catch {
            // ignore concurrently removed entries
          }
          result.push({
            name: entry.name,
            type: info?.isSymbolicLink() ? 'symlink' : info?.isDirectory() ? 'dir' : 'file',
            size: info?.isDirectory() ? null : info?.size ?? null,
            mtime: info?.mtime?.toISOString?.() || null,
          });
        }
        result.sort((a, b) => {
          if (a.type !== b.type) {
            if (a.type === 'dir') return -1;
            if (b.type === 'dir') return 1;
          }
          return a.name.localeCompare(b.name);
        });
        return {
          path: displayPath(root, target),
          entries: result,
          truncated: entries.length > MAX_LIST_ENTRIES,
        };
      },
    },
    {
      name: 'read_file',
      description: '读取面板工作区中的文本文件。可指定起止行。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作区内的文件路径' },
          start_line: { type: 'integer', description: '起始行号（从 1 开始），可选', minimum: 1 },
          end_line: { type: 'integer', description: '结束行号（包含），可选', minimum: 1 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const { root, target } = ensureInside(config, args.path, ctx.workspaceDir);
        const stat = await fsPromises.stat(target);
        if (!stat.isFile()) throw toolError('目标不是文件');
        if (stat.size > MAX_READ_BYTES) {
          throw toolError(`文件过大（${stat.size} 字节），请改读更小的文件或先用 list_files 确认内容。`);
        }
        const buffer = await fsPromises.readFile(target);
        if (buffer.includes(0)) throw toolError('这是二进制文件，read_file 只读取文本');
        const allLines = buffer.toString('utf8').split(/\r?\n/);
        const start = Math.max(1, getInt(args.start_line, 1));
        const endArg = getInt(args.end_line, start + 499);
        const end = Math.max(start, Math.min(allLines.length, endArg));
        const content = allLines.slice(start - 1, end).join('\n');
        return {
          path: displayPath(root, target),
          total_lines: allLines.length,
          start_line: start,
          end_line: end,
          truncated: end < allLines.length,
          content,
        };
      },
    },
    {
      name: 'write_file',
      description: '写入（覆盖）面板工作区中的文本文件，自动创建父目录。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作区内的文件路径' },
          content: { type: 'string', description: '完整文件内容' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const { root, target } = ensureInside(config, args.path, ctx.workspaceDir);
        const content = getText(args.content);
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > MAX_WRITE_BYTES) throw toolError(`内容过大（${bytes} 字节），上限 ${MAX_WRITE_BYTES} 字节`);
        try {
          const existing = await fsPromises.lstat(target);
          if (existing.isDirectory()) throw toolError('目标是一个目录');
          if (existing.isSymbolicLink()) {
            const real = await fsPromises.realpath(target);
            const relReal = path.relative(root, real);
            if (relReal.startsWith('..') || path.isAbsolute(relReal)) throw toolError('符号链接指向工作区外，已拒绝');
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        await fsPromises.mkdir(path.dirname(target), { recursive: true });
        await fsPromises.writeFile(target, content, 'utf8');
        return { path: displayPath(root, target), bytes };
      },
    },
    {
      name: 'delete_file',
      description: '删除面板工作区中的文件。不能删除目录。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作区内的文件路径' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const { root, target } = ensureInside(config, args.path, ctx.workspaceDir);
        const stat = await fsPromises.lstat(target);
        if (stat.isDirectory()) throw toolError('delete_file 不删除目录');
        await fsPromises.unlink(target);
        return { path: displayPath(root, target), deleted: true };
      },
    },
    ...createRouterTools(config),
  ];
}
