import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

function shortHash(value, length = 6) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length);
}

function sanitizeToolName(name) {
  const cleaned = String(name || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'tool';
}

function mcpResultText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  const parts = [];
  if (result.structuredContent) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!item) continue;
      if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
      else if (item.type === 'resource' && item.resource?.text) parts.push(item.resource.text);
      else if (item.type === 'image') parts.push(`[image ${item.mimeType || 'image'}]`);
      else parts.push(JSON.stringify(item));
    }
  }
  if (parts.length === 0) parts.push(JSON.stringify(result));
  return parts.join('\n');
}

export class McpClient {
  constructor({ server, config, logger }) {
    this.server = server;
    this.config = config;
    this.logger = logger || (() => {});
    this.proc = null;
    this.status = 'stopped';
    this.error = null;
    this.tools = [];
    this.logs = [];
    this.pending = new Map();
    this.nextId = 1;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    this.serverInfo = null;
    this.capabilities = null;
    this.initializing = false;
  }

  logLine(line) {
    this.logs.push(String(line).slice(0, 1000));
    if (this.logs.length > 80) this.logs.splice(0, this.logs.length - 80);
  }

  write(message) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    try {
      this.proc.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (error) {
      this.logLine(`stdin write failed: ${error.message}`);
      return false;
    }
  }

  request(method, params, timeoutMs) {
    if (!this.proc) return Promise.reject(new Error('MCP server is not running'));
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs || this.config.toolTimeoutMs || 60000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.server.name} request timed out: ${method}`));
      }, effectiveTimeout);
      this.pending.set(id, { resolve, reject, timer });
      const sent = this.write({ jsonrpc: '2.0', id, method, params });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('MCP server stdin is not writable'));
      }
    });
  }

  notify(method, params) {
    const message = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    this.write(message);
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.method) {
      if (message.id !== undefined) {
        if (message.method === 'ping') {
          this.write({ jsonrpc: '2.0', id: message.id, result: {} });
        } else {
          this.write({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `method not supported: ${message.method}` },
          });
        }
      } else if (message.method === 'notifications/tools/list_changed') {
        this.refreshTools().catch((error) => {
          this.logLine(`refresh tools after notification failed: ${error.message}`);
        });
      }
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const code = message.error.code !== undefined ? ` (${message.error.code})` : '';
        pending.reject(new Error(`${message.error.message || 'MCP error'}${code}`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  consumeStdout(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const message = JSON.parse(trimmed);
      this.handleMessage(message);
    } catch {
      this.logLine(`non-json stdout: ${trimmed.slice(0, 500)}`);
    }
  }

  rejectPending(message) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
      this.pending.delete(id);
    }
  }

  async refreshTools() {
    const tools = [];
    let cursor;
    let pages = 0;
    do {
      const params = cursor ? { cursor } : {};
      const result = await this.request('tools/list', params, 30000);
      if (Array.isArray(result?.tools)) tools.push(...result.tools);
      cursor = result?.nextCursor || null;
      pages += 1;
    } while (cursor && pages < 20);
    this.tools = tools.slice(0, 200);
  }

  async start() {
    if (this.proc) return;
    this.status = 'starting';
    this.error = null;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    this.tools = [];
    this.serverInfo = null;
    this.capabilities = null;
    const command = String(this.server.command || '').trim();
    if (!command) throw new Error('MCP command is empty');
    if (!Array.isArray(this.server.args)) this.server.args = [];
    if (!this.server.env || typeof this.server.env !== 'object') this.server.env = {};

    const child = spawn(command, this.server.args, {
      cwd: this.server.cwd || this.config.home,
      env: { ...process.env, ...this.server.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.proc = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      this.stdoutBuffer += chunk;
      let idx;
      while ((idx = this.stdoutBuffer.indexOf('\n')) >= 0) {
        const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, '');
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        this.consumeStdout(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      this.stderrBuffer += chunk;
      let idx;
      while ((idx = this.stderrBuffer.indexOf('\n')) >= 0) {
        const line = this.stderrBuffer.slice(0, idx).replace(/\r$/, '');
        this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
        this.logLine(line);
      }
    });
    child.on('error', (error) => {
      this.status = 'error';
      this.error = error.message;
      this.logLine(`process error: ${error.message}`);
      this.rejectPending(error.message);
    });
    child.on('exit', (code, signal) => {
      if (this.status !== 'stopping') {
        this.status = 'error';
        this.error = `MCP server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      } else {
        this.status = 'stopped';
      }
      this.proc = null;
      this.rejectPending(this.error || 'MCP server exited');
    });

    try {
      const init = await this.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'ai-panel', version: '0.1.0' },
      }, 30000);
      this.serverInfo = init?.serverInfo || null;
      this.capabilities = init?.capabilities || {};
      this.notify('notifications/initialized');
      await this.refreshTools();
      this.status = 'ready';
      this.error = null;
      this.logger(`MCP ${this.server.name} ready: ${this.tools.length} tool(s)`);
    } catch (error) {
      this.status = 'error';
      this.error = error.message;
      this.logLine(`initialize failed: ${error.message}`);
      await this.stop();
      this.status = 'error';
      this.error = error.message;
      throw error;
    }
  }

  async callTool(toolName, args) {
    if (this.status !== 'ready') throw new Error(`MCP server ${this.server.name} is not ready`);
    const result = await this.request('tools/call', {
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    }, this.config.toolTimeoutMs || 60000);
    if (result?.isError) {
      throw new Error(mcpResultText(result) || 'MCP tool returned an error');
    }
    return mcpResultText(result);
  }

  async stop() {
    const child = this.proc;
    if (!child) {
      this.status = 'stopped';
      return;
    }
    this.status = 'stopping';
    this.rejectPending('MCP server stopped');
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        finish();
      }, 2500);
      child.once('exit', () => {
        clearTimeout(timer);
        finish();
      });
    });
    this.proc = null;
    this.status = 'stopped';
  }
}

export class McpManager {
  constructor({ store, config, logger }) {
    this.store = store;
    this.config = config;
    this.logger = logger || ((...args) => console.error(...args));
    this.clients = new Map();
  }

  _log(message) {
    this.logger(message);
  }

  async startEnabled() {
    for (const server of this.store.listMcpServers()) {
      if (!server.enabled) continue;
      try {
        await this.startServer(server);
      } catch (error) {
        this._log(`MCP ${server.name} failed to start: ${error.message}`);
      }
    }
  }

  async startServer(server) {
    let client = this.clients.get(server.id);
    if (!client) {
      client = new McpClient({ server, config: this.config, logger: (message) => this._log(message) });
      this.clients.set(server.id, client);
    }
    if (client.status === 'ready' || client.status === 'starting') return;
    await client.start();
  }

  async stopServer(id) {
    const client = this.clients.get(id);
    if (!client) return;
    await client.stop();
  }

  async reloadServer(id) {
    const server = this.store.getMcpServer(id);
    await this.stopServer(id);
    if (!server || !server.enabled) {
      this.clients.delete(id);
      return;
    }
    await this.startServer(server);
  }

  async removeServer(id) {
    await this.stopServer(id);
    this.clients.delete(id);
  }

  async stopAll() {
    await Promise.all([...this.clients.keys()].map((id) => this.stopServer(id).catch(() => {})));
  }

  _exposedTools() {
    const list = [];
    const used = new Set();
    for (const server of this.store.listMcpServers()) {
      const client = this.clients.get(server.id);
      if (!client || client.status !== 'ready') continue;
      const sorted = [...client.tools].sort((a, b) => String(a.name).localeCompare(String(b.name)));
      for (const tool of sorted) {
        const original = String(tool.name || '');
        if (!original) continue;
        const token = server.id.replace(/-/g, '');
        let exposed = `mcp_${token}_${sanitizeToolName(original)}`;
        if (exposed.length > 64) exposed = exposed.slice(0, 64);
        if (used.has(exposed)) {
          const suffix = `_${shortHash(original, 4)}`;
          exposed = `${exposed.slice(0, 64 - suffix.length)}${suffix}`;
        }
        used.add(exposed);
        list.push({
          serverId: server.id,
          serverName: server.name,
          toolName: original,
          exposedName: exposed,
          description: tool.description || '',
          inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
        });
      }
    }
    return list;
  }

  toolDefinitions() {
    return this._exposedTools().map((tool) => ({
      type: 'function',
      function: {
        name: tool.exposedName,
        description: tool.description || `${tool.serverName}: ${tool.toolName}`,
        parameters: tool.inputSchema,
      },
    }));
  }

  async callTool(exposedName, args) {
    const tool = this._exposedTools().find((entry) => entry.exposedName === exposedName);
    if (!tool) throw new Error(`MCP tool not found: ${exposedName}`);
    const client = this.clients.get(tool.serverId);
    if (!client) throw new Error(`MCP server not running: ${tool.serverName}`);
    return client.callTool(tool.toolName, args);
  }

  listServers() {
    return this.store.listMcpServers().map((server) => {
      const client = this.clients.get(server.id);
      return {
        ...server,
        status: client ? client.status : server.enabled ? 'stopped' : 'disabled',
        error: client?.error || null,
        serverInfo: client?.serverInfo || null,
        capabilities: client?.capabilities || null,
        tools: client?.tools || [],
        logs: client?.logs || [],
      };
    });
  }
}
