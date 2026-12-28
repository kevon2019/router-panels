import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export function defaultHome() {
  return process.env.AI_PANEL_HOME || path.resolve(MODULE_DIR, '..');
}

export function loadConfig() {
  const home = defaultHome();
  const configPath = process.env.AI_PANEL_CONFIG || path.join(home, 'config.json');
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw);

  const config = {
    host: '0.0.0.0',
    port: 7865,
    accessPassword: '',
    sessionCookie: 'ai_panel_session',
    cookieMaxAgeSeconds: 604800,
    workspaceDir: path.join(home, 'workspace'),
    traeUrl: 'https://work.trae.cn/',
    publicUrl: 'https://trae.example.com',
    defaultContextWindow: 128000,
    defaultMaxTokens: 4096,
    maxToolIterations: 8,
    defaultSystemPrompt: '',
    web: { allowPrivate: false, maxChars: 20000 },
    approval: { mode: 'auto', onAsk: 'deny', audit: true },
    providerRequestTimeoutMs: 600000,
    toolTimeoutMs: 60000,
    ...parsed,
  };

  config.home = home;
  config.configPath = configPath;
  config.dataDir = path.join(home, 'data');
  config.dbPath = path.join(config.dataDir, 'panel.db');
  config.logDir = path.join(home, 'log');
  config.web = { allowPrivate: false, maxChars: 20000, ...(parsed.web || {}) };
  config.approval = { mode: 'auto', onAsk: 'deny', audit: true, ...(parsed.approval || {}) };
  if (!config.approval.auditLog) {
    config.approval.auditLog = path.join(config.logDir, 'approval.log');
  }
  config.workspaceDir = path.resolve(home, config.workspaceDir);
  config.port = Number(config.port) || 7865;

  if (!config.accessPassword) {
    throw new Error('config.json: accessPassword is required');
  }

  for (const dir of [config.dataDir, config.logDir, config.workspaceDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return config;
}
