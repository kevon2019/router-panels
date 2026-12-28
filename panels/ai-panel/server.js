import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.js';
import { Store } from './lib/db.js';
import { Auth } from './lib/auth.js';
import {
  getClientIp,
  isSecureRequest,
  readJsonBody,
  sendError,
  sendFile,
  sendJson,
  sendText,
  sseEnd,
  sseSend,
  sseStart,
} from './lib/http-utils.js';
import { createBuiltinTools } from './lib/tools.js';
import { listArtifacts, resolveArtifact } from './lib/artifacts.js';
import { McpManager } from './lib/mcp.js';
import { closeMcpSseSessions, handleMcpHttp } from './lib/mcp-http.js';
import { listModels } from './lib/provider-client.js';
import { buildContext, builtinToolDefinitions, runAgentTurn } from './lib/agent.js';
import { normalizeWorkspaces, workspaceRootFor } from './lib/workspaces.js';
import { APPROVAL_MODES, MODE_IDS, normalizeMode, modeForWorkspace } from './lib/policy.js';
import { saveUploadStream, findUpload, ALLOWED_EXT } from './lib/attachments.js';

const config = loadConfig();
const store = new Store(config.dbPath);
const auth = new Auth(config);
const builtinTools = createBuiltinTools(config);
const builtinToolDefs = builtinToolDefinitions(builtinTools);
const routerTools = builtinTools.filter((tool) => tool.name.startsWith('router_'));
const mcpManager = new McpManager({
  store,
  config,
  logger: (message) => console.error(`[mcp] ${message}`),
});

const AUTOMATION_READ_ONLY_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'list_files',
  'read_file',
  'router_status',
  'router_network',
  'router_logs',
  'router_processes',
  'router_services',
]);
const automationReadOnlyTools = builtinTools.filter((tool) => AUTOMATION_READ_ONLY_TOOLS.has(tool.name));
const automationMcpBridge = {
  toolDefinitions: () => [],
  callTool: async () => {
    throw new Error('自动化任务只允许使用只读内置工具');
  },
};
let automationScheduler = null;
let automationBusy = false;

function nextRunAt(minutes) {
  const interval = Math.max(5, Math.min(1440, Number(minutes) || 60));
  return new Date(Date.now() + interval * 60000).toISOString();
}

function automationSessionPrompt() {
  return `${config.defaultSystemPrompt}\n\n这是一个本地定时自动化任务。只允许使用只读工具；不要修改文件、服务、网络或系统配置。`;
}

function createSseCollector() {
  const events = [];
  let buffer = '';
  const res = {
    writableEnded: false,
    destroyed: false,
    write(chunk) {
      buffer += String(chunk);
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of block.split('\n')) {
          if (line.startsWith('data: ')) {
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {
              // ignore malformed event
            }
          }
        }
        index = buffer.indexOf('\n\n');
      }
      return true;
    },
    end() {
      res.writableEnded = true;
      return true;
    },
  };
  return { res, events };
}

async function runAutomation(automation, { manual = false } = {}) {
  if (automationBusy) {
    if (manual) {
      const error = new Error('自动化任务正在运行，请稍后再试');
      error.statusCode = 409;
      throw error;
    }
    return;
  }
  automationBusy = true;
  const provider = automation.provider_id ? store.getProvider(automation.provider_id) : null;
  const model = automation.model || provider?.models?.[0] || null;
  const interval = automation.interval_minutes || 60;
  try {
    if (!provider) throw new Error('自动化任务没有可用的模型供应商');
    if (!model) throw new Error('自动化任务没有可用的模型');
    store.updateAutomation(automation.id, {
      last_status: 'running',
      last_run_at: new Date().toISOString(),
      last_error: null,
      next_run_at: nextRunAt(interval),
    });
    const session = store.createSession({
      title: `[自动化] ${automation.name}`.slice(0, 120),
      provider_id: provider.id,
      model,
      system_prompt: automationSessionPrompt(),
      tools_enabled: 1,
    });
    store.addMessage(session.id, { role: 'user', content: automation.prompt });
    const collector = createSseCollector();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(15 * 60000, (Number(config.providerRequestTimeoutMs) || 600000) + 60000),
    );
    try {
      await runAgentTurn({
        config,
        store,
        mcpManager: automationMcpBridge,
        builtinTools: automationReadOnlyTools,
        session,
        res: collector.res,
        signal: controller.signal,
        logger: (message) => console.error(`[automation ${automation.id}] ${message}`),
      });
    } finally {
      clearTimeout(timer);
    }
    const errorEvent = collector.events.find((event) => event?.type === 'error');
    const doneEvent = collector.events.find((event) => event?.type === 'done');
    if (errorEvent || !doneEvent) {
      store.updateAutomation(automation.id, {
        last_status: 'error',
        last_error: errorEvent?.message || '自动化任务未完成',
        last_session_id: session.id,
        next_run_at: nextRunAt(interval),
      });
    } else {
      store.updateAutomation(automation.id, {
        last_status: 'success',
        last_error: null,
        last_session_id: session.id,
        next_run_at: nextRunAt(interval),
      });
    }
  } catch (error) {
    console.error(`[automation ${automation.id}] ${error?.message || error}`);
    store.updateAutomation(automation.id, {
      last_status: 'error',
      last_error: error?.message || String(error),
      next_run_at: nextRunAt(interval),
    });
  } finally {
    automationBusy = false;
  }
}

function startAutomationScheduler() {
  if (automationScheduler) return;
  automationScheduler = setInterval(async () => {
    if (automationBusy) return;
    let due;
    try {
      due = store.listDueAutomations(new Date().toISOString());
    } catch (error) {
      console.error(`[automation] list failed: ${error?.message || error}`);
      return;
    }
    for (const automation of due) {
      if (automationBusy) break;
      try {
        await runAutomation(automation);
      } catch (error) {
        console.error(`[automation] run failed: ${error?.message || error}`);
      }
    }
  }, 60000);
}

const PANEL_NAME = 'Trae AI工作台';
const VERSION = '0.1.0';

const TOKEN_PLAN_PRESETS = [
  {
    id: 'bailian-token-cn',
    name: '阿里云百炼 Token Plan（中国内地）',
    region: '中国内地 · 北京',
    base_url: 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    console_url: 'https://bailian.console.aliyun.com/',
    api_key_url: 'https://bailian.console.aliyun.com/',
    docs_url: 'https://www.alibabacloud.com/help/zh/model-studio/get-api-key',
    api_key_hint: 'sk-sp- 开头；在控制台“我的订阅 → Token Plan”查看 API Key 和 Base URL',
    note: '把 Base URL 中的 {WorkspaceId} 替换为控制台“我的订阅”里的 Workspace ID；Token Plan 的 API Key 与 Base URL 必须配套。',
  },
  {
    id: 'bailian-token-intl',
    name: '阿里云百炼 Token Plan（国际 / 新加坡）',
    region: '国际 · 新加坡',
    base_url: 'https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    console_url: 'https://bailian.console.alibabacloud.com/',
    api_key_url: 'https://bailian.console.alibabacloud.com/',
    docs_url: 'https://www.alibabacloud.com/help/zh/model-studio/get-api-key',
    api_key_hint: 'sk-sp- 开头；在控制台“我的订阅 → Token Plan”查看 API Key 和 Base URL',
    note: '国际站 Token Plan 的 Workspace ID 与 API Key 要在国际站控制台查看；把 Base URL 中的 {WorkspaceId} 替换掉。',
  },
  {
    id: 'tencent-tokenhub-cn',
    name: '腾讯云 TokenHub Token Plan（中国内地）',
    region: '中国内地 · 广州',
    base_url: 'https://tokenhub.tencentmaas.com/plan/v3',
    console_url: 'https://console.cloud.tencent.com/tokenhub/',
    api_key_url: 'https://console.cloud.tencent.com/tokenhub/apikey',
    docs_url: 'https://cloud.tencent.com/document/product/1823/142862',
    api_key_hint: '在 TokenHub 控制台“API Key 管理”创建 Token Plan API Key',
    note: 'TokenHub 的 API Key 按开通地域使用；不支持跨地域、跨站点调用。中国内地使用本 Base URL。',
  },
  {
    id: 'tencent-tokenhub-intl',
    name: '腾讯云 TokenHub Token Plan（国际 / 新加坡）',
    region: '国际 · 新加坡',
    base_url: 'https://tokenhub-intl.tencentmaas.com/plan/v3',
    console_url: 'https://console.tencentcloud.com/tokenhub/',
    api_key_url: 'https://console.tencentcloud.com/tokenhub/apikey',
    docs_url: 'https://cloud.tencent.com/document/product/1823/142862',
    api_key_hint: '在腾讯云国际站 TokenHub 控制台创建 API Key',
    note: 'TokenHub 国际站使用本 Base URL；不支持跨地域、跨站点调用，请确认订阅开通地域。',
  },
];

function setCommonHeaders(res) {
  const frameSources = ["'self'"];
  const csp = [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    `frame-src ${frameSources.join(' ')}`,
    "frame-ancestors 'self' http://192.168.1.254 http://192.168.1.254:80 https://192.168.1.254 https://192.168.1.254:443 https://*.example.com http://luci.example.com",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), display-capture=(self)');
}

function fail(status, message, code) {
  const error = new Error(message);
  error.statusCode = status;
  if (code) error.code = code;
  return error;
}

function asText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function normalizeModels(value) {
  if (typeof value === 'string') {
    return value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
  }
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => asText(item).trim()).filter(Boolean))];
  }
  return [];
}

function normalizeHeaders(value) {
  if (value === undefined || value === null || value === '') return {};
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw fail(400, 'headers 必须是 JSON 对象');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail(400, 'headers 必须是 JSON 对象');
  const headers = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (!/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(key)) throw fail(400, `headers 中的键不合法：${key}`);
    headers[key] = String(val);
  }
  return headers;
}

function validateProvider(input, { partial = false } = {}) {
  const result = {};
  if (!partial || input.name !== undefined) {
    const name = asText(input.name).trim();
    if (!name) throw fail(400, '提供商名称不能为空');
    if (name.length > 100) throw fail(400, '提供商名称过长');
    result.name = name;
  }
  if (!partial || input.base_url !== undefined) {
    const baseUrl = asText(input.base_url).trim().replace(/\/+$/, '');
    if (/\{[^}]+\}/.test(baseUrl)) {
      throw fail(400, '请先替换 API 地址中的占位符（例如 {WorkspaceId}）');
    }
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw fail(400, 'API 地址不是合法 URL');
    }
    if (!/^https?:$/.test(parsed.protocol)) throw fail(400, 'API 地址只支持 http:// 或 https://');
    if (parsed.search || parsed.hash) throw fail(400, 'API 地址不要包含 query 或 hash');
    if (parsed.username || parsed.password) throw fail(400, 'API 地址不要内嵌用户名和密码');
    result.base_url = baseUrl;
  }
  if (!partial || input.models !== undefined) {
    result.models = normalizeModels(input.models);
    if (result.models.length > 500) throw fail(400, '模型列表过长');
  }
  if (input.api_key !== undefined) {
    result.api_key = asText(input.api_key);
  }
  if (input.headers !== undefined) {
    result.headers = normalizeHeaders(input.headers);
  }
  if (input.context_window !== undefined) {
    const value = Number(input.context_window);
    if (!Number.isFinite(value) || value < 1000 || value > 2000000) {
      throw fail(400, '上下文窗口必须在 1000 到 2000000 之间');
    }
    result.context_window = Math.trunc(value);
  }
  if (input.max_tokens !== undefined) {
    const value = Number(input.max_tokens);
    if (!Number.isFinite(value) || value < 1 || value > 200000) {
      throw fail(400, '最大输出必须在 1 到 200000 之间');
    }
    result.max_tokens = Math.trunc(value);
  }
  result.api = 'openai-completions';
  return result;
}

function maskProvider(provider) {
  if (!provider) return null;
  const { api_key: apiKey, ...rest } = provider;
  return {
    ...rest,
    has_api_key: Boolean(apiKey),
    api_key_preview: apiKey ? `${apiKey.slice(0, 3)}...${apiKey.slice(-4)}` : '',
  };
}

function validateSessionPatch(input) {
  const patch = {};
  // __sx: 归档 / 置顶
  if (input.archived !== undefined) patch.archived = Boolean(input.archived);
  if (input.pinned !== undefined) patch.pinned = Boolean(input.pinned);
  if (input.title !== undefined) {
    const title = asText(input.title).trim();
    patch.title = title ? title.slice(0, 120) : '新任务';
  }
  if (input.provider_id !== undefined) {
    if (input.provider_id === null || input.provider_id === '') patch.provider_id = null;
    else {
      const providerId = asText(input.provider_id);
      if (!store.getProvider(providerId)) throw fail(400, '模型供应商不存在');
      patch.provider_id = providerId;
    }
  }
  if (input.model !== undefined) {
    patch.model = input.model === null || input.model === '' ? null : asText(input.model);
  }
  if (input.system_prompt !== undefined) {
    patch.system_prompt = asText(input.system_prompt).slice(0, 200000);
  }
  if (input.tools_enabled !== undefined) {
    patch.tools_enabled = Boolean(input.tools_enabled);
  }
  if (input.workspace_id !== undefined) {
    patch.workspace_id = input.workspace_id ? asText(input.workspace_id) : null;
  }
  return patch;
}

function parseArgs(value) {
  if (value === undefined || value === null || value === '') return [];
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw fail(400, 'args 必须是 JSON 数组');
    }
  }
  if (!Array.isArray(parsed)) throw fail(400, 'args 必须是数组');
  const args = parsed.map((item) => asText(item));
  if (args.length > 200) throw fail(400, 'args 过多');
  return args;
}

function parseEnv(value) {
  if (value === undefined || value === null || value === '') return {};
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw fail(400, 'env 必须是 JSON 对象');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail(400, 'env 必须是对象');
  const env = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw fail(400, `env 变量名不合法：${key}`);
    env[key] = asText(val);
  }
  return env;
}

function validateMcp(input, { partial = false } = {}) {
  const result = {};
  if (!partial || input.name !== undefined) {
    const name = asText(input.name).trim();
    if (!name) throw fail(400, 'MCP 名称不能为空');
    result.name = name.slice(0, 100);
  }
  if (!partial || input.command !== undefined) {
    const command = asText(input.command).trim();
    if (!command) throw fail(400, 'MCP 命令不能为空');
    result.command = command;
  }
  if (!partial || input.args !== undefined) result.args = parseArgs(input.args);
  if (!partial || input.env !== undefined) result.env = parseEnv(input.env);
  if (!partial || input.cwd !== undefined) {
    result.cwd = input.cwd === null || input.cwd === '' ? null : asText(input.cwd).trim();
  }
  if (!partial || input.enabled !== undefined) result.enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  return result;
}

function validateTemplate(input, { partial = false } = {}) {
  const result = {};
  if (!partial || input.name !== undefined) {
    const name = asText(input.name).trim();
    if (!name) throw fail(400, '模板名称不能为空');
    if (name.length > 100) throw fail(400, '模板名称过长');
    result.name = name;
  }
  if (!partial || input.description !== undefined) {
    result.description = asText(input.description).slice(0, 500);
  }
  if (!partial || input.prompt !== undefined) {
    const prompt = asText(input.prompt);
    if (!prompt.trim()) throw fail(400, '模板提示词不能为空');
    if (prompt.length > 20000) throw fail(400, '模板提示词过长');
    result.prompt = prompt;
  }
  return result;
}

function validateAutomation(input, { partial = false } = {}) {
  const result = {};
  if (!partial || input.name !== undefined) {
    const name = asText(input.name).trim();
    if (!name) throw fail(400, '自动化名称不能为空');
    result.name = name.slice(0, 100);
  }
  if (!partial || input.prompt !== undefined) {
    const prompt = asText(input.prompt);
    if (!prompt.trim()) throw fail(400, '自动化提示词不能为空');
    if (prompt.length > 20000) throw fail(400, '自动化提示词过长');
    result.prompt = prompt;
  }
  if (!partial || input.provider_id !== undefined) {
    const providerId = asText(input.provider_id).trim();
    if (!providerId) {
      if (!partial) throw fail(400, '请选择模型供应商');
      result.provider_id = null;
    } else {
      if (!store.getProvider(providerId)) throw fail(400, '模型供应商不存在');
      result.provider_id = providerId;
    }
  }
  if (!partial || input.model !== undefined) {
    result.model = input.model === null || input.model === '' ? null : asText(input.model).trim();
  }
  if (!partial || input.interval_minutes !== undefined) {
    const interval = Number(input.interval_minutes);
    if (!Number.isFinite(interval) || interval < 5 || interval > 1440) {
      throw fail(400, '自动化间隔必须在 5 到 1440 分钟之间');
    }
    result.interval_minutes = Math.trunc(interval);
  }
  if (input.enabled !== undefined) result.enabled = Boolean(input.enabled);
  return result;
}

function sessionTitleFrom(text) {
  const cleaned = asText(text).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 60) : '新任务';
}

function getSessionContext(session, messages) {
  if (!session.provider_id) return null;
  const provider = store.getProvider(session.provider_id);
  if (!provider) return null;
  const tools = session.tools_enabled ? [...builtinToolDefs, ...mcpManager.toolDefinitions()] : [];
  const context = buildContext({ config, session, messages, provider, tools });
  const { messages: _messages, ...summary } = context;
  return { ...summary, toolCount: tools.length };
}

async function handle(req, res) {
  setCommonHeaders(res);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (pathname === '/healthz' && method === 'GET') {
    sendText(res, 200, 'ok');
    return;
  }

  if (pathname === '/' || pathname === '/index.html' || pathname === '/app.js' || pathname === '/markdown.js' || pathname === '/style.css' || pathname === '/favicon.svg' || pathname === '/extras.js' || pathname === '/attachui.js' || pathname === '/approvui.js' || pathname === '/shotui.js' || pathname === '/composer.js' || pathname === '/sendui.js' || pathname === '/interject.js' || pathname === '/sessionui.js') {
    if (method !== 'GET') {
      sendError(res, 405, 'method not allowed');
      return;
    }
    const files = {
      '/': ['index.html', 'text/html; charset=utf-8'],
      '/index.html': ['index.html', 'text/html; charset=utf-8'],
      '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
      '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
      '/style.css': ['style.css', 'text/css; charset=utf-8'],
      '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
      '/extras.js': ['extras.js', 'text/javascript; charset=utf-8'],
      '/attachui.js': ['attachui.js', 'text/javascript; charset=utf-8'],
      '/approvui.js': ['approvui.js', 'text/javascript; charset=utf-8'],
      '/shotui.js': ['shotui.js', 'text/javascript; charset=utf-8'],
      '/composer.js': ['composer.js', 'text/javascript; charset=utf-8'],
      '/sendui.js': ['sendui.js', 'text/javascript; charset=utf-8'],
      '/interject.js': ['interject.js', 'text/javascript; charset=utf-8'],
      '/sessionui.js': ['sessionui.js', 'text/javascript; charset=utf-8'],
    };
    const [filename, contentType] = files[pathname];
    sendFile(res, path.join(config.home, 'public', filename), contentType);
    return;
  }

  if (pathname === '/mcp' || pathname === '/mcp/sse' || pathname === '/mcp/message') {
    await handleMcpHttp(req, res, { pathname, auth, routerTools, config });
    return;
  }

  if (pathname === '/api/login' && method === 'POST') {
    const body = await readJsonBody(req, 64 * 1024);
    const ip = getClientIp(req);
    const result = auth.login(ip, asText(body.password).trim());
    if (!result.ok) {
      if (result.error === 'too_many_attempts') {
        sendJson(res, 429, { error: '登录尝试过多，请稍后再试', retryAfter: result.retryAfter }, { 'Retry-After': String(result.retryAfter) });
      } else {
        sendError(res, 401, '登录密码不正确');
      }
      return;
    }
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.cookieFor(result.id, isSecureRequest(req)) });
    return;
  }

  if (pathname === '/api/logout' && method === 'POST') {
    auth.logout(req);
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie(isSecureRequest(req)) });
    return;
  }

  if (pathname.startsWith('/api/')) {
    if (!auth.isAuthenticated(req)) {
      sendError(res, 401, '未登录或登录已过期', 'unauthorized');
      return;
    }
  }

  if (pathname === '/api/me' && method === 'GET') {
    sendJson(res, 200, {
      authenticated: true,
      panel: {
        name: PANEL_NAME,
        version: VERSION,
        traeUrl: config.traeUrl,
        workspace: config.workspaceDir,
        publicUrl: config.publicUrl,
        mcp: {
          url: `${config.publicUrl}/mcp`,
          sseUrl: `${config.publicUrl}/mcp/sse`,
          auth: '使用面板登录密码',
        },
      },
    });
    return;
  }

  if (pathname === '/api/providers' && method === 'GET') {
    sendJson(res, 200, { providers: store.listProviders().map(maskProvider) });
    return;
  }

  if (pathname === '/api/providers/presets' && method === 'GET') {
    sendJson(res, 200, { presets: TOKEN_PLAN_PRESETS });
    return;
  }

  if (pathname === '/api/providers' && method === 'POST') {
    const input = await readJsonBody(req);
    const provider = store.createProvider(validateProvider(input));
    sendJson(res, 201, { provider: maskProvider(provider) });
    return;
  }

  if (pathname === '/api/providers/test' && method === 'POST') {
    const input = await readJsonBody(req);
    const providerId = asText(input.provider_id).trim();
    const saved = providerId ? store.getProvider(providerId) : null;
    if (providerId && !saved) {
      sendError(res, 404, '提供商不存在');
      return;
    }
    const baseUrl = input.base_url !== undefined ? input.base_url : saved?.base_url;
    const apiKey = input.api_key !== undefined && asText(input.api_key) !== ''
      ? input.api_key
      : saved?.api_key || '';
    const headers = input.headers !== undefined ? input.headers : saved?.headers || {};
    const draft = validateProvider({ base_url: baseUrl, api_key: apiKey, headers }, { partial: true });
    if (!draft.base_url) {
      sendError(res, 400, '请填写 API 地址');
      return;
    }
    const provider = { api: 'openai-completions', ...draft };
    try {
      const models = await listModels(provider, { timeoutMs: 30000 });
      sendJson(res, 200, { ok: true, models });
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error.message || '获取模型失败' });
    }
    return;
  }

  let match = /^\/api\/providers\/([^/]+)$/.exec(pathname);
  if (match && method === 'PUT') {
    const id = decodeURIComponent(match[1]);
    if (!store.getProvider(id)) {
      sendError(res, 404, '提供商不存在');
      return;
    }
    const input = await readJsonBody(req);
    const provider = store.updateProvider(id, validateProvider(input, { partial: true }));
    sendJson(res, 200, { provider: maskProvider(provider) });
    return;
  }
  if (match && method === 'DELETE') {
    const id = decodeURIComponent(match[1]);
    if (!store.getProvider(id)) {
      sendError(res, 404, '提供商不存在');
      return;
    }
    store.deleteProvider(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  match = /^\/api\/providers\/([^/]+)\/test$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    const provider = store.getProvider(id);
    if (!provider) {
      sendError(res, 404, '提供商不存在');
      return;
    }
    try {
      const models = await listModels(provider, { timeoutMs: 30000 });
      sendJson(res, 200, { ok: true, models });
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error.message || '测试失败' });
    }
    return;
  }

  if (pathname === '/api/sessions' && method === 'GET') {
    sendJson(res, 200, { sessions: store.listSessions() });
    return;
  }

  if (pathname === '/api/sessions' && method === 'POST') {
    const input = await readJsonBody(req);
    const providers = store.listProviders();
    let providerId = input.provider_id ? asText(input.provider_id) : null;
    let provider = null;
    if (providerId) {
      provider = store.getProvider(providerId);
      if (!provider) {
        sendError(res, 400, '模型供应商不存在');
        return;
      }
    } else if (providers.length > 0) {
      provider = providers[0];
      providerId = provider.id;
    }
    const model = input.model ? asText(input.model) : provider?.models?.[0] || null;
    const session = store.createSession({
      title: input.title ? asText(input.title) : '新任务',
      provider_id: providerId,
      model,
      system_prompt: input.system_prompt !== undefined ? asText(input.system_prompt) : config.defaultSystemPrompt,
      tools_enabled: input.tools_enabled === undefined ? 1 : input.tools_enabled ? 1 : 0,
      workspace_id: input.workspace_id ? asText(input.workspace_id) : null,
    });
    sendJson(res, 201, { session });
    return;
  }

  if (pathname === '/api/sessions/search' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) {
      sendJson(res, 200, { sessions: [], query: '' });
      return;
    }
    sendJson(res, 200, { sessions: store.searchSessions(q), query: q });
    return;
  }

  match = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeURIComponent(match[1]);
    const session = store.getSession(id);
    if (!session) {
      sendError(res, 404, '任务不存在');
      return;
    }
    const messages = store.listMessages(id);
    sendJson(res, 200, { session, messages, context: getSessionContext(session, messages) });
    return;
  }
  if (match && method === 'PATCH') {
    const id = decodeURIComponent(match[1]);
    const session = store.getSession(id);
    if (!session) {
      sendError(res, 404, '任务不存在');
      return;
    }
    const input = await readJsonBody(req);
    const patch = validateSessionPatch(input);
    const updated = store.updateSession(id, patch);
    sendJson(res, 200, { session: updated });
    return;
  }
  if (match && method === 'DELETE') {
    const id = decodeURIComponent(match[1]);
    if (!store.getSession(id)) {
      sendError(res, 404, '任务不存在');
      return;
    }
    store.deleteSession(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  match = /^\/api\/sessions\/([^/]+)\/clear$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    if (!store.getSession(id)) {
      sendError(res, 404, '任务不存在');
      return;
    }
    store.clearMessages(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  // 插入对话：只写入对话记录，不请求模型（可用作备注/上下文铺垫）
  match = /^\/api\/sessions\/([^/]+)\/messages\/insert$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    const session = store.getSession(id);
    if (!session) {
      sendError(res, 404, '任务不存在');
      return;
    }
    const body = await readJsonBody(req, 2 * 1024 * 1024);
    const content = asText(body.content);
    if (!content.trim()) {
      sendError(res, 400, '消息内容不能为空');
      return;
    }
    if (content.length > 200000) {
      sendError(res, 400, '消息过长');
      return;
    }
    store.addMessage(id, { role: 'user', content, meta: { inserted: true } });
    if (!session.title || session.title === '新任务') {
      store.updateSession(id, { title: sessionTitleFrom(content) });
    }
    sendJson(res, 201, { ok: true });
    return;
  }

  match = /^\/api\/sessions\/([^/]+)\/duplicate$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    if (!store.getSession(id)) {
      sendError(res, 404, '任务不存在');
      return;
    }
    const session = store.duplicateSession(id);
    sendJson(res, 201, { session });
    return;
  }

  match = /^\/api\/sessions\/([^/]+)\/export$/.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeURIComponent(match[1]);
    const session = store.getSession(id);
    if (!session) {
      sendError(res, 404, '任务不存在');
      return;
    }
    const messages = store.listMessages(id);
    const format = (url.searchParams.get('format') || 'md').toLowerCase();
    if (format === 'json') {
      const body = JSON.stringify({ session, messages }, null, 2);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="session-' + id + '.json"',
      });
      res.end(body);
      return;
    }
    const lines = ['# ' + (session.title || '未命名任务'), ''];
    lines.push('- 创建时间：' + session.created_at);
    lines.push('- 最后更新：' + session.updated_at);
    lines.push('- 模型：' + (session.model || '未指定'));
    lines.push('');
    for (const m of messages) {
      const who = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : (m.role === 'tool' ? ('工具 ' + (m.name || '')) : m.role);
      lines.push('## ' + who);
      lines.push('');
      lines.push(String(m.content || '').trim() || '（空）');
      lines.push('');
    }
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'attachment; filename="session-' + id + '.md"',
    });
    res.end(lines.join('\n'));
    return;
  }

  match = /^\/api\/sessions\/([^/]+)\/messages$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    const session = store.getSession(id);
    if (!session) {
      sendError(res, 404, '任务不存在');
      return;
    }
    const body = await readJsonBody(req, 2 * 1024 * 1024);
    let content = asText(body.content);
    const attachments = [];
    for (const item of Array.isArray(body.attachments) ? body.attachments.slice(0, 8) : []) {
      const found = await findUpload(workspaceRootFor(config, session.workspace_id), item?.id);
      if (found) attachments.push({ id: found.id, name: found.name, size: found.size, ext: found.ext });
    }
    if (!content.trim() && attachments.length === 0) {
      sendError(res, 400, '消息内容不能为空');
      return;
    }
    if (content.length > 200000) {
      sendError(res, 400, '消息过长');
      return;
    }
    const provider = session.provider_id ? store.getProvider(session.provider_id) : null;
    if (!provider) {
      sendError(res, 400, '任务没有可用的模型供应商');
      return;
    }
    if (!session.model) {
      sendError(res, 400, '任务没有选择模型');
      return;
    }

    store.addMessage(id, { role: 'user', content, meta: attachments.length ? { attachments } : null });
    if (!session.title || session.title === '新任务') {
      store.updateSession(id, { title: sessionTitleFrom(content) });
    }

    const controller = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished) controller.abort();
    });
    sseStart(res);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(':\n\n');
        } catch {
          // ignore
        }
      }
    }, 15000);
    try {
      await runAgentTurn({
        config,
        store,
        mcpManager,
        builtinTools,
        session,
        res,
        signal: controller.signal,
        logger: (message) => console.error(`[chat] ${message}`),
      });
    } catch (error) {
      if (!controller.signal.aborted && !res.writableEnded) {
        sseSend(res, { type: 'error', message: error.message || '服务端错误' });
      }
    } finally {
      finished = true;
      clearInterval(heartbeat);
      sseEnd(res);
    }
    return;
  }

  if (pathname === '/api/templates' && method === 'GET') {
    sendJson(res, 200, { templates: store.listTemplates() });
    return;
  }

  if (pathname === '/api/templates' && method === 'POST') {
    const input = await readJsonBody(req);
    const template = store.createTemplate(validateTemplate(input));
    sendJson(res, 201, { template });
    return;
  }

  match = /^\/api\/templates\/([^/]+)$/.exec(pathname);
  if (match && method === 'PATCH') {
    const id = decodeURIComponent(match[1]);
    if (!store.getTemplate(id)) {
      sendError(res, 404, '模板不存在');
      return;
    }
    const input = await readJsonBody(req);
    const template = store.updateTemplate(id, validateTemplate(input, { partial: true }));
    sendJson(res, 200, { template });
    return;
  }
  if (match && method === 'DELETE') {
    const id = decodeURIComponent(match[1]);
    if (!store.getTemplate(id)) {
      sendError(res, 404, '模板不存在');
      return;
    }
    store.deleteTemplate(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/automations' && method === 'GET') {
    sendJson(res, 200, { automations: store.listAutomations() });
    return;
  }

  if (pathname === '/api/automations' && method === 'POST') {
    const input = await readJsonBody(req);
    const data = validateAutomation(input);
    const provider = store.getProvider(data.provider_id);
    if (!data.model) data.model = provider?.models?.[0] || null;
    if (!data.model) throw fail(400, '请选择模型');
    if (data.enabled === undefined) data.enabled = true;
    data.next_run_at = nextRunAt(data.interval_minutes ?? 60);
    const automation = store.createAutomation(data);
    sendJson(res, 201, { automation });
    return;
  }

  match = /^\/api\/automations\/([^/]+)$/.exec(pathname);
  if (match && method === 'PATCH') {
    const id = decodeURIComponent(match[1]);
    const existing = store.getAutomation(id);
    if (!existing) {
      sendError(res, 404, '自动化不存在');
      return;
    }
    const input = await readJsonBody(req);
    const patch = validateAutomation(input, { partial: true });
    if (patch.provider_id && !patch.model) {
      const provider = store.getProvider(patch.provider_id);
      patch.model = provider?.models?.[0] || null;
    }
    if (patch.interval_minutes !== undefined || patch.enabled !== undefined) {
      patch.next_run_at = nextRunAt(patch.interval_minutes ?? existing.interval_minutes);
    }
    const automation = store.updateAutomation(id, patch);
    sendJson(res, 200, { automation });
    return;
  }
  if (match && method === 'DELETE') {
    const id = decodeURIComponent(match[1]);
    if (!store.getAutomation(id)) {
      sendError(res, 404, '自动化不存在');
      return;
    }
    store.deleteAutomation(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  match = /^\/api\/automations\/([^/]+)\/run$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    const automation = store.getAutomation(id);
    if (!automation) {
      sendError(res, 404, '自动化不存在');
      return;
    }
    if (automationBusy) {
      sendError(res, 409, '自动化任务正在运行，请稍后再试');
      return;
    }
    runAutomation(automation, { manual: true }).catch((error) => {
      console.error(`[automation] manual run failed: ${error?.message || error}`);
    });
    sendJson(res, 202, { ok: true, started: true });
    return;
  }

  if (pathname === '/api/uploads' && method === 'POST') {
    const rawName = req.headers['x-file-name'];
    const originalName = rawName ? decodeURIComponent(String(rawName)) : 'file';
    const wsId = url.searchParams.get('workspace');
    const wsRoot = workspaceRootFor(config, wsId);
    const limit = Number(config.attachments?.maxBytes) || 20 * 1024 * 1024;
    try {
      const saved = await saveUploadStream(req, wsRoot, originalName, { maxBytes: limit });
      sendJson(res, 201, { attachment: saved });
    } catch (error) {
      if (!res.headersSent) sendError(res, error.statusCode || 400, error.message || '上传失败');
    }
    return;
  }

  if (pathname === '/api/approval' && method === 'GET') {
    sendJson(res, 200, {
      mode: normalizeMode(config.approval?.mode),
      byWorkspace: { ...(config.approval?.byWorkspace || {}) },
      workspaces: normalizeWorkspaces(config).map((w) => ({ id: w.id, name: w.name, mode: modeForWorkspace(config, w.id) })),
      modes: APPROVAL_MODES,
      audit: config.approval?.audit !== false,
    });
    return;
  }

  if (pathname === '/api/approval' && method === 'PATCH') {
    const input = await readJsonBody(req, 16 * 1024);
    const mode = String(input.mode || '').trim();
    if (!MODE_IDS.includes(mode)) {
      sendError(res, 400, `未知的审批模式：${mode}`);
      return;
    }
    const wsId = String(input.workspace_id || '').trim();
    if (wsId && !normalizeWorkspaces(config).some((w) => w.id === wsId)) {
      sendError(res, 400, `工作区不存在：${wsId}`);
      return;
    }
    config.approval = wsId
      ? { ...(config.approval || {}), byWorkspace: { ...(config.approval?.byWorkspace || {}), [wsId]: mode } }
      : { ...(config.approval || {}), mode };
    try {
      const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
      raw.approval = wsId
        ? { ...(raw.approval || {}), byWorkspace: { ...(raw.approval?.byWorkspace || {}), [wsId]: mode } }
        : { ...(raw.approval || {}), mode };
      fs.writeFileSync(config.configPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    } catch (error) {
      console.error(`[approval] persist failed: ${error?.message || error}`);
    }
    console.error(`[approval] ${wsId ? 'workspace ' + wsId : 'global'} -> ${mode}`);
    sendJson(res, 200, { mode: normalizeMode(config.approval?.mode), byWorkspace: { ...(config.approval?.byWorkspace || {}) }, modes: APPROVAL_MODES });
    return;
  }

  if (pathname === '/api/workspaces' && method === 'GET') {
    sendJson(res, 200, { workspaces: normalizeWorkspaces(config) });
    return;
  }

  if (pathname === '/api/artifacts' && method === 'GET') {
    try {
      const result = await listArtifacts(workspaceRootFor(config, url.searchParams.get('workspace')));
      sendJson(res, 200, result);
    } catch (error) {
      sendError(res, 500, error?.message || '读取产物失败');
    }
    return;
  }

  if (pathname === '/api/artifacts/file' && method === 'GET') {
    const inputPath = url.searchParams.get('path') || '';
    let info;
    try {
      info = await resolveArtifact(workspaceRootFor(config, url.searchParams.get('workspace')), inputPath);
    } catch (error) {
      sendError(res, 400, error?.message || '文件不存在');
      return;
    }
    if (info.stat.size > 20 * 1024 * 1024) {
      sendError(res, 413, '文件过大，无法下载');
      return;
    }
    const base = path.basename(info.relative);
    const fallback = base.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const data = fs.readFileSync(info.target);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(base)}`,
    });
    res.end(data);
    return;
  }

  if (pathname === '/api/plugins/catalog' && method === 'GET') {
    const demoInstalled = mcpManager.listServers().some((server) => server.name === '示例 MCP');
    sendJson(res, 200, {
      plugins: [
        {
          id: 'router-debug',
          name: '路由器诊断工具',
          description: '只读查看系统、网络、日志、进程和 procd 服务状态。已作为内置工具提供。',
          type: 'builtin',
          installed: true,
          tools: ['router_status', 'router_network', 'router_logs', 'router_processes', 'router_services'],
        },
        {
          id: 'web-research',
          name: '网页检索',
          description: '必应 RSS 搜索和公开网页抓取，适合查询外部资料。已内置。',
          type: 'builtin',
          installed: true,
          tools: ['web_search', 'web_fetch'],
        },
        {
          id: 'workspace-files',
          name: '工作区文件',
          description: '读写 /mnt/data/ai-panel/workspace 内的文件，产物页可下载。已内置。',
          type: 'builtin',
          installed: true,
          tools: ['list_files', 'read_file', 'write_file', 'delete_file'],
        },
        {
          id: 'mcp-demo',
          name: '示例 MCP 服务器',
          description: '本地 stdio MCP 示例，提供 echo 与 server_time 工具；安装后以子进程运行。',
          type: 'mcp',
          installed: demoInstalled,
          install: {
            name: '示例 MCP',
            command: '/mnt/data/ai-panel/runtime/node',
            args: ['--jitless', '--max-old-space-size=32', '/mnt/data/ai-panel/examples/mcp-demo.mjs'],
            env: {},
            cwd: '/mnt/data/ai-panel',
            enabled: true,
          },
        },
      ],
    });
    return;
  }

  if (pathname === '/api/tools' && method === 'GET') {
    sendJson(res, 200, {
      builtin: builtinTools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      mcp: mcpManager.listServers().map((server) => ({
        id: server.id,
        name: server.name,
        status: server.status,
        tools: (server.tools || []).map((tool) => ({ name: tool.name, description: tool.description || '' })),
      })),
    });
    return;
  }

  if (pathname === '/api/mcp/servers' && method === 'GET') {
    sendJson(res, 200, { servers: mcpManager.listServers() });
    return;
  }

  if (pathname === '/api/mcp/servers' && method === 'POST') {
    const input = await readJsonBody(req);
    const server = store.createMcpServer(validateMcp(input));
    try {
      await mcpManager.reloadServer(server.id);
    } catch (error) {
      console.error(`[mcp] start failed: ${error.message}`);
    }
    const entry = mcpManager.listServers().find((item) => item.id === server.id);
    sendJson(res, 201, { server: entry });
    return;
  }

  match = /^\/api\/mcp\/servers\/([^/]+)$/.exec(pathname);
  if (match && method === 'PUT') {
    const id = decodeURIComponent(match[1]);
    if (!store.getMcpServer(id)) {
      sendError(res, 404, 'MCP 服务器不存在');
      return;
    }
    const input = await readJsonBody(req);
    store.updateMcpServer(id, validateMcp(input, { partial: true }));
    try {
      await mcpManager.reloadServer(id);
    } catch (error) {
      console.error(`[mcp] restart failed: ${error.message}`);
    }
    const entry = mcpManager.listServers().find((item) => item.id === id);
    sendJson(res, 200, { server: entry });
    return;
  }
  if (match && method === 'DELETE') {
    const id = decodeURIComponent(match[1]);
    if (!store.getMcpServer(id)) {
      sendError(res, 404, 'MCP 服务器不存在');
      return;
    }
    store.deleteMcpServer(id);
    await mcpManager.removeServer(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  match = /^\/api\/mcp\/servers\/([^/]+)\/reconnect$/.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeURIComponent(match[1]);
    if (!store.getMcpServer(id)) {
      sendError(res, 404, 'MCP 服务器不存在');
      return;
    }
    try {
      await mcpManager.reloadServer(id);
    } catch (error) {
      console.error(`[mcp] reconnect failed: ${error.message}`);
    }
    const entry = mcpManager.listServers().find((item) => item.id === id);
    sendJson(res, 200, { server: entry });
    return;
  }

  sendError(res, 404, 'not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(`[http] ${error?.stack || error}`);
    if (!res.headersSent) {
      sendError(res, error.statusCode || 500, error.message || 'internal error');
    } else if (!res.writableEnded) {
      if (String(res.getHeader('Content-Type') || '').includes('text/event-stream')) {
        sseSend(res, { type: 'error', message: error.message || 'internal error' });
      }
      res.end();
    }
  });
});
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal}, shutting down`);
  server.close();
  const forceTimer = setTimeout(() => {
    console.error('[server] forced shutdown after timeout');
    process.exit(1);
  }, 5000);
  if (automationScheduler) {
    clearInterval(automationScheduler);
    automationScheduler = null;
  }
  closeMcpSseSessions();
  await mcpManager.stopAll().catch((error) => console.error(`[mcp] stopAll: ${error.message}`));
  clearTimeout(forceTimer);
  try {
    store.close();
  } catch {
    // ignore
  }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (error) => console.error(`[uncaught] ${error?.stack || error}`));
process.on('unhandledRejection', (error) => console.error(`[unhandled] ${error?.stack || error}`));

server.listen(config.port, config.host, () => {
  console.log(`[server] ${PANEL_NAME} ${VERSION} listening on http://${config.host}:${config.port}`);
  startAutomationScheduler();
  mcpManager.startEnabled().catch((error) => console.error(`[mcp] startFailed: ${error.message}`));
});
