import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

function now() {
  return new Date().toISOString();
}

function parseJson(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export class Store {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        api TEXT NOT NULL DEFAULT 'openai-completions',
        models TEXT NOT NULL DEFAULT '[]',
        headers TEXT NOT NULL DEFAULT '{}',
        context_window INTEGER NOT NULL DEFAULT 128000,
        max_tokens INTEGER NOT NULL DEFAULT 4096,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新任务',
        provider_id TEXT,
        model TEXT,
        system_prompt TEXT NOT NULL DEFAULT '',
        tools_enabled INTEGER NOT NULL DEFAULT 1,
        workspace_id TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        tool_calls TEXT,
        tool_call_id TEXT,
        name TEXT,
        meta TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        args TEXT NOT NULL DEFAULT '[]',
        env TEXT NOT NULL DEFAULT '{}',
        cwd TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        provider_id TEXT,
        model TEXT,
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        last_run_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'never',
        last_error TEXT,
        last_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    // 迁移：给老库补 sessions.workspace_id
    try {
      const cols = this.db.prepare('PRAGMA table_info(sessions)').all();
      if (!cols.some((c) => c.name === 'workspace_id')) {
        this.db.exec('ALTER TABLE sessions ADD COLUMN workspace_id TEXT');
      }
    } catch {
      // 迁移失败不阻塞启动；缺失时按默认工作区处理
    }
    // 迁移：给老库补 sessions.archived / pinned
    try {
      const cols2 = this.db.prepare('PRAGMA table_info(sessions)').all();
      if (!cols2.some((c) => c.name === 'archived')) {
        this.db.exec('ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
      }
      if (!cols2.some((c) => c.name === 'pinned')) {
        this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
      }
    } catch {
      // 迁移失败不阻塞启动
    }
    this.stmts = {
      listProviders: this.db.prepare('SELECT * FROM providers ORDER BY created_at ASC'),
      getProvider: this.db.prepare('SELECT * FROM providers WHERE id = ?'),
      insertProvider: this.db.prepare(`
        INSERT INTO providers (id, name, base_url, api_key, api, models, headers, context_window, max_tokens, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateProvider: this.db.prepare(`
        UPDATE providers SET name = ?, base_url = ?, api_key = ?, api = ?, models = ?, headers = ?,
          context_window = ?, max_tokens = ?, updated_at = ? WHERE id = ?
      `),
      deleteProvider: this.db.prepare('DELETE FROM providers WHERE id = ?'),
      clearSessionProvider: this.db.prepare('UPDATE sessions SET provider_id = NULL, model = NULL, updated_at = ? WHERE provider_id = ?'),

      listSessions: this.db.prepare(`
        SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
        FROM sessions s ORDER BY s.pinned DESC, s.updated_at DESC
      `),
      getSession: this.db.prepare('SELECT * FROM sessions WHERE id = ?'),
      insertSession: this.db.prepare(`
        INSERT INTO sessions (id, title, provider_id, model, system_prompt, tools_enabled, workspace_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateSession: this.db.prepare(`
        UPDATE sessions SET title = ?, provider_id = ?, model = ?, system_prompt = ?, tools_enabled = ?, workspace_id = ?, archived = ?, pinned = ?, updated_at = ? WHERE id = ?
      `),
      deleteSession: this.db.prepare('DELETE FROM sessions WHERE id = ?'),
      touchSession: this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?'),

      listMessages: this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC'),
      insertMessage: this.db.prepare(`
        INSERT INTO messages (id, session_id, role, content, tool_calls, tool_call_id, name, meta, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      clearMessages: this.db.prepare('DELETE FROM messages WHERE session_id = ?'),

      listMcp: this.db.prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC'),
      getMcp: this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?'),
      insertMcp: this.db.prepare(`
        INSERT INTO mcp_servers (id, name, command, args, env, cwd, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateMcp: this.db.prepare(`
        UPDATE mcp_servers SET name = ?, command = ?, args = ?, env = ?, cwd = ?, enabled = ?, updated_at = ? WHERE id = ?
      `),
      deleteMcp: this.db.prepare('DELETE FROM mcp_servers WHERE id = ?'),

      listTemplates: this.db.prepare('SELECT * FROM templates ORDER BY updated_at DESC'),
      getTemplate: this.db.prepare('SELECT * FROM templates WHERE id = ?'),
      insertTemplate: this.db.prepare(`
        INSERT INTO templates (id, name, description, prompt, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      updateTemplate: this.db.prepare(`
        UPDATE templates SET name = ?, description = ?, prompt = ?, updated_at = ? WHERE id = ?
      `),
      deleteTemplate: this.db.prepare('DELETE FROM templates WHERE id = ?'),

      listAutomations: this.db.prepare('SELECT * FROM automations ORDER BY updated_at DESC'),
      getAutomation: this.db.prepare('SELECT * FROM automations WHERE id = ?'),
      insertAutomation: this.db.prepare(`
        INSERT INTO automations
          (id, name, prompt, provider_id, model, interval_minutes, enabled, next_run_at,
           last_run_at, last_status, last_error, last_session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateAutomation: this.db.prepare(`
        UPDATE automations SET name = ?, prompt = ?, provider_id = ?, model = ?, interval_minutes = ?,
          enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?, last_error = ?,
          last_session_id = ?, updated_at = ? WHERE id = ?
      `),
      deleteAutomation: this.db.prepare('DELETE FROM automations WHERE id = ?'),
      listDueAutomations: this.db.prepare(`
        SELECT * FROM automations
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC LIMIT 20
      `),
      clearAutomationProvider: this.db.prepare(`
        UPDATE automations SET provider_id = NULL, model = NULL, enabled = 0, updated_at = ? WHERE provider_id = ?
      `),
    };
  }

  close() {
    this.db.close();
  }

  // ---- providers ----
  _provider(row) {
    if (!row) return null;
    return {
      ...row,
      models: parseJson(row.models, []),
      headers: parseJson(row.headers, {}),
      context_window: Number(row.context_window) || 128000,
      max_tokens: Number(row.max_tokens) || 4096,
    };
  }

  listProviders() {
    return this.stmts.listProviders.all().map((r) => this._provider(r));
  }

  getProvider(id) {
    return this._provider(this.stmts.getProvider.get(id));
  }

  createProvider(input) {
    const id = crypto.randomUUID();
    const t = now();
    this.stmts.insertProvider.run(
      id,
      input.name,
      input.base_url,
      input.api_key || '',
      input.api || 'openai-completions',
      JSON.stringify(input.models || []),
      JSON.stringify(input.headers || {}),
      Number(input.context_window) || 128000,
      Number(input.max_tokens) || 4096,
      t,
      t,
    );
    return this.getProvider(id);
  }

  updateProvider(id, input) {
    const existing = this.getProvider(id);
    if (!existing) return null;
    this.stmts.updateProvider.run(
      input.name ?? existing.name,
      input.base_url ?? existing.base_url,
      input.api_key !== undefined && input.api_key !== null && input.api_key !== '' ? input.api_key : existing.api_key,
      input.api ?? existing.api,
      JSON.stringify(input.models ?? existing.models),
      JSON.stringify(input.headers ?? existing.headers),
      Number(input.context_window ?? existing.context_window) || 128000,
      Number(input.max_tokens ?? existing.max_tokens) || 4096,
      now(),
      id,
    );
    return this.getProvider(id);
  }

  deleteProvider(id) {
    this.stmts.clearSessionProvider.run(now(), id);
    this.stmts.clearAutomationProvider.run(now(), id);
    this.stmts.deleteProvider.run(id);
  }

  // ---- sessions ----
  listSessions() {
    return this.stmts.listSessions.all();
  }

  getSession(id) {
    return this.stmts.getSession.get(id) || null;
  }

  createSession(input) {
    const id = crypto.randomUUID();
    const t = now();
    this.stmts.insertSession.run(
      id,
      input.title || '新任务',
      input.provider_id || null,
      input.model || null,
      input.system_prompt ?? '',
      input.tools_enabled === 0 ? 0 : 1,
      input.workspace_id || null,
      t,
      t,
    );
    return this.getSession(id);
  }

  updateSession(id, patch) {
    const s = this.getSession(id);
    if (!s) return null;
    this.stmts.updateSession.run(
      patch.title !== undefined ? patch.title : s.title,
      patch.provider_id !== undefined ? patch.provider_id : s.provider_id,
      patch.model !== undefined ? patch.model : s.model,
      patch.system_prompt !== undefined ? patch.system_prompt : s.system_prompt,
      patch.tools_enabled !== undefined ? (patch.tools_enabled ? 1 : 0) : s.tools_enabled,
      patch.workspace_id !== undefined ? patch.workspace_id : s.workspace_id,
      patch.archived !== undefined ? (patch.archived ? 1 : 0) : (Number(s.archived) === 1 ? 1 : 0),
      patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (Number(s.pinned) === 1 ? 1 : 0),
      now(),
      id,
    );
    return this.getSession(id);
  }

  deleteSession(id) {
    this.stmts.deleteSession.run(id);
  }

  touchSession(id) {
    this.stmts.touchSession.run(now(), id);
  }

  duplicateSession(id) {
    const src = this.getSession(id);
    if (!src) return null;
    const copy = this.createSession({
      title: String(src.title || '新任务').slice(0, 100) + '（副本）',
      provider_id: src.provider_id,
      model: src.model,
      system_prompt: src.system_prompt,
      tools_enabled: src.tools_enabled,
      workspace_id: src.workspace_id,
    });
    for (const m of this.listMessages(id)) {
      this.stmts.insertMessage.run(
        crypto.randomUUID(), copy.id, m.role, m.content,
        m.tool_calls ? JSON.stringify(m.tool_calls) : null,
        m.tool_call_id || null, m.name || null,
        m.meta ? JSON.stringify(m.meta) : null,
        m.created_at || now(),
      );
    }
    return this.getSession(copy.id);
  }

  searchSessions(keyword) {
    const raw = String(keyword || '').trim();
    if (!raw) return [];
    const like = '%' + raw + '%';
    const stmt = this.db.prepare(
      'SELECT s.*, '
      + '(SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count, '
      + '(SELECT COUNT(*) FROM messages m2 WHERE m2.session_id = s.id AND m2.content LIKE ?) AS hit_count '
      + 'FROM sessions s WHERE s.title LIKE ? '
      + 'OR EXISTS (SELECT 1 FROM messages m3 WHERE m3.session_id = s.id AND m3.content LIKE ?) '
      + 'ORDER BY s.pinned DESC, s.updated_at DESC LIMIT 50'
    );
    return stmt.all(like, like, like);
  }

  // ---- messages ----
  listMessages(sessionId) {
    return this.stmts.listMessages.all(sessionId).map((r) => ({
      ...r,
      tool_calls: parseJson(r.tool_calls, null),
      meta: parseJson(r.meta, null),
    }));
  }

  addMessage(sessionId, message) {
    const id = message.id || crypto.randomUUID();
    const t = now();
    this.stmts.insertMessage.run(
      id,
      sessionId,
      message.role,
      message.content ?? '',
      message.tool_calls ? JSON.stringify(message.tool_calls) : null,
      message.tool_call_id || null,
      message.name || null,
      message.meta ? JSON.stringify(message.meta) : null,
      t,
    );
    this.stmts.touchSession.run(t, sessionId);
    return { ...message, id, session_id: sessionId, created_at: t };
  }

  clearMessages(sessionId) {
    this.stmts.clearMessages.run(sessionId);
    this.stmts.touchSession.run(now(), sessionId);
  }

  // ---- MCP ----
  _mcp(row) {
    if (!row) return null;
    return {
      ...row,
      args: parseJson(row.args, []),
      env: parseJson(row.env, {}),
      enabled: Number(row.enabled) === 1,
    };
  }

  listMcpServers() {
    return this.stmts.listMcp.all().map((r) => this._mcp(r));
  }

  getMcpServer(id) {
    return this._mcp(this.stmts.getMcp.get(id));
  }

  createMcpServer(input) {
    const id = crypto.randomUUID();
    const t = now();
    this.stmts.insertMcp.run(
      id,
      input.name,
      input.command,
      JSON.stringify(input.args || []),
      JSON.stringify(input.env || {}),
      input.cwd || null,
      input.enabled === false ? 0 : 1,
      t,
      t,
    );
    return this.getMcpServer(id);
  }

  updateMcpServer(id, input) {
    const existing = this.getMcpServer(id);
    if (!existing) return null;
    this.stmts.updateMcp.run(
      input.name ?? existing.name,
      input.command ?? existing.command,
      JSON.stringify(input.args ?? existing.args),
      JSON.stringify(input.env ?? existing.env),
      input.cwd !== undefined ? input.cwd : existing.cwd,
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
      now(),
      id,
    );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id) {
    this.stmts.deleteMcp.run(id);
  }

  // ---- templates ----
  listTemplates() {
    return this.stmts.listTemplates.all();
  }

  getTemplate(id) {
    return this.stmts.getTemplate.get(id) || null;
  }

  createTemplate(input) {
    const id = crypto.randomUUID();
    const t = now();
    this.stmts.insertTemplate.run(
      id,
      input.name,
      input.description || '',
      input.prompt,
      t,
      t,
    );
    return this.getTemplate(id);
  }

  updateTemplate(id, input) {
    const existing = this.getTemplate(id);
    if (!existing) return null;
    this.stmts.updateTemplate.run(
      input.name ?? existing.name,
      input.description ?? existing.description,
      input.prompt ?? existing.prompt,
      now(),
      id,
    );
    return this.getTemplate(id);
  }

  deleteTemplate(id) {
    this.stmts.deleteTemplate.run(id);
  }

  // ---- automations ----
  _automation(row) {
    if (!row) return null;
    return {
      ...row,
      interval_minutes: Number(row.interval_minutes) || 60,
      enabled: Number(row.enabled) === 1,
    };
  }

  listAutomations() {
    return this.stmts.listAutomations.all().map((row) => this._automation(row));
  }

  getAutomation(id) {
    return this._automation(this.stmts.getAutomation.get(id));
  }

  listDueAutomations(nowIso) {
    return this.stmts.listDueAutomations.all(nowIso).map((row) => this._automation(row));
  }

  createAutomation(input) {
    const id = crypto.randomUUID();
    const t = now();
    const interval = Math.max(5, Math.min(1440, Number(input.interval_minutes) || 60));
    const nextRunAt = input.next_run_at || new Date(Date.now() + interval * 60000).toISOString();
    this.stmts.insertAutomation.run(
      id,
      input.name,
      input.prompt,
      input.provider_id || null,
      input.model || null,
      interval,
      input.enabled === false ? 0 : 1,
      nextRunAt,
      null,
      'never',
      null,
      null,
      t,
      t,
    );
    return this.getAutomation(id);
  }

  updateAutomation(id, input) {
    const existing = this.getAutomation(id);
    if (!existing) return null;
    const interval = input.interval_minutes !== undefined
      ? Math.max(5, Math.min(1440, Number(input.interval_minutes) || existing.interval_minutes))
      : existing.interval_minutes;
    this.stmts.updateAutomation.run(
      input.name ?? existing.name,
      input.prompt ?? existing.prompt,
      input.provider_id !== undefined ? input.provider_id : existing.provider_id,
      input.model !== undefined ? input.model : existing.model,
      interval,
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
      input.next_run_at !== undefined ? input.next_run_at : existing.next_run_at,
      input.last_run_at !== undefined ? input.last_run_at : existing.last_run_at,
      input.last_status !== undefined ? input.last_status : existing.last_status,
      input.last_error !== undefined ? input.last_error : existing.last_error,
      input.last_session_id !== undefined ? input.last_session_id : existing.last_session_id,
      now(),
      id,
    );
    return this.getAutomation(id);
  }

  deleteAutomation(id) {
    this.stmts.deleteAutomation.run(id);
  }
}
