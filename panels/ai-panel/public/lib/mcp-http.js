import crypto from 'node:crypto';
import { getClientIp, readJsonBody, sendJson } from './http-utils.js';

const PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const STREAMABLE_SESSION_ID = crypto.randomBytes(16).toString('hex');
const SSE_HEARTBEAT_MS = 25000;
const SSE_SESSIONS = new Map();
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isAllowedTraeOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return false;
  return /^https:\/\/([a-z0-9-]+\.)*trae\.(cn|ai|com\.cn)$/i.test(origin);
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!isAllowedTraeOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, x-api-key, x-mcp-api-key',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Max-Age': '600',
  };
}

function extractKey(req, url) {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.trim()) {
    const value = authorization.trim();
    if (/^bearer\s+/i.test(value)) return value.replace(/^bearer\s+/i, '').trim();
    return value;
  }
  for (const name of ['x-api-key', 'x-mcp-api-key', 'mcp-api-key']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (url) {
    for (const name of ['key', 'api_key', 'token']) {
      const value = url.searchParams.get(name);
      if (value) return value.trim();
    }
  }
  return '';
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function protocolVersion(requested) {
  return PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
}

function toolList(routerTools) {
  return routerTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }));
}

async function callTool(name, args, { routerTools, config }) {
  const tool = routerTools.find((item) => item.name === name);
  if (!tool) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.toolTimeoutMs || 60000);
  try {
    const result = await tool.execute(args && typeof args === 'object' ? args : {}, {
      signal: controller.signal,
      config,
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: 'text', text: error?.message || String(error) }],
      isError: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function processRpc(message, context) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(message.id ?? null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id;
  const params = message.params && typeof message.params === 'object' ? message.params : {};

  if (!hasId) {
    // Notifications (including notifications/initialized) do not get a response.
    return null;
  }

  switch (message.method) {
    case 'initialize': {
      const version = protocolVersion(params.protocolVersion);
      return rpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'trae-router-debug', version: '1.0.0' },
        instructions:
          '这些工具只读查看 QWRT 路由器的系统、网络、日志、进程和 procd 服务状态。不会执行修改、重启或断网操作。',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: toolList(context.routerTools) });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      if (!name) return rpcError(id, -32602, 'tools/call 缺少 name');
      const result = await callTool(name, params.arguments, context);
      if (result === null) return rpcError(id, -32602, `未知工具: ${name}`);
      return rpcResult(id, result);
    }
    case 'resources/list':
      return rpcResult(id, { resources: [] });
    case 'prompts/list':
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `method not supported: ${message.method}`);
  }
}

async function processRpcBody(body, context) {
  if (Array.isArray(body)) {
    const responses = [];
    for (const message of body) {
      const response = await processRpc(message, context);
      if (response !== null) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return processRpc(body, context);
}

function mcpAuthHeaders() {
  return {
    'Mcp-Session-Id': STREAMABLE_SESSION_ID,
  };
}

function sendMcpAuthError(res, result, cors, url) {
  if (result.error === 'too_many_attempts') {
    sendJson(
      res,
      429,
      rpcError(null, -32001, 'MCP 鉴权尝试过多，请稍后再试'),
      { ...cors, 'Retry-After': String(result.retryAfter || 60) },
    );
    return;
  }
  sendJson(
    res,
    401,
    rpcError(null, -32001, 'MCP 鉴权失败：请使用面板登录密码'),
    { ...cors, 'WWW-Authenticate': 'Bearer' },
  );
  void url;
}

async function readBody(req) {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (error) {
    const err = new Error(error?.message || 'invalid request body');
    err.statusCode = error?.statusCode || 400;
    throw err;
  }
}

async function handleStreamable(req, res, url, context, cors) {
  const method = req.method || 'GET';
  if (method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if (method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      sendJson(res, error.statusCode || 400, rpcError(null, -32700, error.message || 'Parse error'), cors);
      return;
    }
    let response;
    try {
      response = await processRpcBody(body, context);
    } catch (error) {
      sendJson(res, 200, rpcError(null, -32603, error?.message || 'Internal error'), {
        ...cors,
        ...mcpAuthHeaders(),
      });
      return;
    }
    if (response === null) {
      res.writeHead(202, { ...cors, ...mcpAuthHeaders() });
      res.end();
      return;
    }
    sendJson(res, 200, response, { ...cors, ...mcpAuthHeaders() });
    return;
  }
  if (method === 'GET') {
    // Streamable HTTP GET is optional for server-initiated SSE; this server is stateless
    // and exposes its SSE transport at /mcp/sse instead.
    res.writeHead(405, { ...cors, Allow: 'POST', ...mcpAuthHeaders() });
    res.end();
    return;
  }
  if (method === 'DELETE') {
    res.writeHead(204, { ...cors, ...mcpAuthHeaders() });
    res.end();
    return;
  }
  res.writeHead(405, { ...cors, Allow: 'GET, POST, DELETE, OPTIONS' });
  res.end();
  void url;
}

function sseEndpointUrl(req, sessionId) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (req.socket.encrypted ? 'https' : 'http');
  const host = req.headers.host || 'localhost';
  return `${proto}://${host}/mcp/message?sessionId=${encodeURIComponent(sessionId)}`;
}

function sseCleanup(sessionId) {
  const session = SSE_SESSIONS.get(sessionId);
  if (!session) return;
  clearInterval(session.heartbeat);
  SSE_SESSIONS.delete(sessionId);
  if (!session.res.writableEnded) {
    try {
      session.res.end();
    } catch {
      // ignore
    }
  }
}

function handleSseGet(req, res, url, context, cors) {
  if ((req.method || 'GET') === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if ((req.method || 'GET') !== 'GET') {
    res.writeHead(405, { ...cors, Allow: 'GET, OPTIONS' });
    res.end();
    return;
  }
  const sessionId = crypto.randomBytes(20).toString('hex');
  res.writeHead(200, {
    ...cors,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  res.flushHeaders?.();
  res.write(`event: endpoint\ndata: ${sseEndpointUrl(req, sessionId)}\n\n`);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(': ping\n\n');
      } catch {
        // ignore
      }
    }
  }, SSE_HEARTBEAT_MS);
  const session = { res, heartbeat, ip: getClientIp(req), createdAt: Date.now() };
  SSE_SESSIONS.set(sessionId, session);
  const cleanup = () => sseCleanup(sessionId);
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('close', cleanup);
  void url;
  void context;
}

async function handleSsePost(req, res, url, context, cors) {
  if ((req.method || 'GET') === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if ((req.method || 'GET') !== 'POST') {
    res.writeHead(405, { ...cors, Allow: 'POST, OPTIONS' });
    res.end();
    return;
  }
  const sessionId = url.searchParams.get('sessionId') || '';
  const session = SSE_SESSIONS.get(sessionId);
  if (!session) {
    sendJson(res, 404, rpcError(null, -32001, 'SSE session not found'), cors);
    return;
  }
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    sendJson(res, error.statusCode || 400, rpcError(null, -32700, error.message || 'Parse error'), cors);
    return;
  }
  res.writeHead(202, cors);
  res.end();
  processRpcBody(body, context)
    .then((response) => {
      if (response === null || !session || session.res.writableEnded || session.res.destroyed) return;
      const messages = Array.isArray(response) ? response : [response];
      for (const message of messages) {
        session.res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      }
    })
    .catch((error) => {
      if (session && !session.res.writableEnded && !session.res.destroyed) {
        session.res.write(
          `event: message\ndata: ${JSON.stringify(rpcError(null, -32603, error?.message || 'Internal error'))}\n\n`,
        );
      }
    });
}

export async function handleMcpHttp(req, res, deps) {
  const { pathname, auth, routerTools, config } = deps;
  const url = new URL(req.url, 'http://localhost');
  const cors = corsHeaders(req);
  const method = req.method || 'GET';

  if (pathname === '/mcp') {
    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const key = extractKey(req, url);
    const authResult = auth.verifyMcpKey(getClientIp(req), key);
    if (!authResult.ok) {
      sendMcpAuthError(res, authResult, cors, url);
      return;
    }
    await handleStreamable(req, res, url, { routerTools, config }, cors);
    return;
  }

  if (pathname === '/mcp/sse') {
    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const key = extractKey(req, url);
    const authResult = auth.verifyMcpKey(getClientIp(req), key);
    if (!authResult.ok) {
      sendMcpAuthError(res, authResult, cors, url);
      return;
    }
    handleSseGet(req, res, url, { routerTools, config }, cors);
    return;
  }

  if (pathname === '/mcp/message') {
    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const sessionId = url.searchParams.get('sessionId') || '';
    const sessionExists = SSE_SESSIONS.has(sessionId);
    const key = extractKey(req, url);
    if (!sessionExists) {
      const authResult = auth.verifyMcpKey(getClientIp(req), key);
      if (!authResult.ok) {
        sendMcpAuthError(res, authResult, cors, url);
        return;
      }
    }
    await handleSsePost(req, res, url, { routerTools, config }, cors);
    return;
  }

  sendJson(res, 404, rpcError(null, -32004, 'MCP endpoint not found'), cors);
}

export function closeMcpSseSessions() {
  for (const sessionId of [...SSE_SESSIONS.keys()]) sseCleanup(sessionId);
}
