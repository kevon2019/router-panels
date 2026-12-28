import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const privateList = new net.BlockList();
for (const [net4, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  privateList.addSubnet(net4, prefix, 'ipv4');
}
for (const [net6, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
]) {
  privateList.addSubnet(net6, prefix, 'ipv6');
}

export function isPrivateAddress(address) {
  let value = String(address || '').trim().replace(/^\[|\]$/g, '');
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (net.isIP(mapped) === 4) return isPrivateAddress(mapped);
  }
  const family = net.isIP(value);
  if (family === 4) return privateList.check(value, 'ipv4');
  if (family === 6) return privateList.check(value, 'ipv6');
  return true;
}

function httpError(message, statusCode) {
  const error = new Error(message);
  if (statusCode) error.statusCode = statusCode;
  return error;
}

export function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function stripHtml(html) {
  const text = String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ');
  return decodeEntities(text).trim();
}

function parseCharset(contentType) {
  const match = /charset=([^;]+)/i.exec(String(contentType || ''));
  if (!match) return 'utf-8';
  return match[1].trim().replace(/^["']|["']$/g, '') || 'utf-8';
}

export function decodeBody(buffer, contentType) {
  const charset = parseCharset(contentType);
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function decompress(buffer, encoding) {
  const value = String(encoding || '').toLowerCase();
  if (!value || value === 'identity') return buffer;
  try {
    if (value.includes('gzip')) return zlib.gunzipSync(buffer);
    if (value.includes('deflate')) return zlib.inflateSync(buffer);
    if (value.includes('br')) return zlib.brotliDecompressSync(buffer);
  } catch {
    return buffer;
  }
  return buffer;
}

async function assertPublicHost(hostname, allowPrivate) {
  const host = String(hostname || '').trim().replace(/^\[|\]$/g, '');
  if (!host) throw httpError('URL has no hostname', 400);
  if (allowPrivate) return;
  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw httpError(`DNS lookup failed for ${host}`, 502);
  }
  if (!addresses.length) throw httpError(`DNS lookup returned no addresses for ${host}`, 502);
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw httpError(`blocked private/loopback address for ${host}`, 403);
    }
  }
}

function requestOnce(url, { method = 'GET', headers = {}, signal, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(httpError('request aborted', 499));
      return;
    }
    let settled = false;
    let req = null;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const abortHandler = () => {
      if (req) req.destroy(httpError('request aborted', 499));
      settle(httpError('request aborted', 499));
    };

    try {
      req = (url.protocol === 'https:' ? https : http).request(url, { method, headers }, (res) => {
        const chunks = [];
        let size = 0;
        let truncated = false;
        res.on('data', (chunk) => {
          if (truncated) return;
          size += chunk.length;
          if (size > maxBytes) {
            const remaining = maxBytes - (size - chunk.length);
            if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
            truncated = true;
            settle(null, {
              status: res.statusCode,
              headers: res.headers,
              body: decompress(Buffer.concat(chunks), res.headers['content-encoding']),
              truncated: true,
            });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          settle(null, {
            status: res.statusCode,
            headers: res.headers,
            body: decompress(Buffer.concat(chunks), res.headers['content-encoding']),
            truncated,
          });
        });
        res.on('error', (error) => settle(error));
      });
    } catch (error) {
      settle(error);
      return;
    }

    req.on('error', (error) => {
      if (settled) return;
      if (error.statusCode) settle(error);
      else settle(httpError(error.message, 502));
    });
    req.on('timeout', () => req.destroy(httpError('web request timed out', 504)));
    req.setTimeout(timeoutMs);
    timer = setTimeout(() => {
      if (req) req.destroy(httpError('web request timed out', 504));
    }, timeoutMs);
    signal?.addEventListener('abort', abortHandler, { once: true });
    req.end();
  });
}

export async function fetchUrl(inputUrl, options = {}) {
  const {
    allowPrivate = false,
    maxBytes = 5 * 1024 * 1024,
    timeoutMs = 20000,
    signal,
    headers = {},
  } = options;

  let current;
  try {
    current = new URL(inputUrl);
  } catch {
    throw httpError('invalid URL', 400);
  }
  if (!/^https?:$/.test(current.protocol)) throw httpError('only http and https URLs are allowed', 400);
  if (current.username || current.password) throw httpError('URLs with embedded credentials are not allowed', 400);

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    await assertPublicHost(current.hostname, allowPrivate);
    const response = await requestOnce(current, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AI-Panel/0.1)',
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        ...headers,
      },
      signal,
      timeoutMs,
      maxBytes,
    });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
      const next = new URL(response.headers.location, current);
      if (!/^https?:$/.test(next.protocol)) throw httpError('redirected to a non-http(s) URL', 502);
      if (next.username || next.password) throw httpError('redirect URL has embedded credentials', 400);
      current = next;
      continue;
    }
    return { ...response, finalUrl: current.toString() };
  }
  throw httpError('too many redirects', 502);
}
