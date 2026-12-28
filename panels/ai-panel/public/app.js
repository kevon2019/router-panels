import { renderMarkdown } from './markdown.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const els = {
  loginView: $('#login-view'),
  loginForm: $('#login-form'),
  loginPassword: $('#login-password'),
  loginError: $('#login-error'),
  app: $('#app'),
  nav: $('#nav'),
  navItems: $$('#nav .nav-item'),
  sessionPanel: $('#session-panel'),
  newSessionBtn: $('#new-session-btn'),
  sessionList: $('#session-list'),
  panelVersion: $('#panel-version'),
  logoutBtn: $('#logout-btn'),
  views: {
    chat: $('#view-chat'),
    providers: $('#view-providers'),
    plugins: $('#view-plugins'),
    automations: $('#view-automations'),
    templates: $('#view-templates'),
    artifacts: $('#view-artifacts'),
  },
  chatTitle: $('#chat-title'),
  renameSessionBtn: $('#rename-session-btn'),
  modelSelect: $('#model-select'),
  toolsToggle: $('#tools-toggle'),
  systemPromptBtn: $('#system-prompt-btn'),
  clearContextBtn: $('#clear-context-btn'),
  contextInfo: $('#context-info'),
  messageList: $('#message-list'),
  composer: $('#composer'),
  messageInput: $('#message-input'),
  sendBtn: $('#send-btn'),
  addProviderBtn: $('#add-provider-btn'),
  traeOfficialLink: $('#trae-official-link'),
  providerFormWrap: $('#provider-form-wrap'),
  providerForm: $('#provider-form'),
  providerFormTitle: $('#provider-form-title'),
  providerPresetNote: $('#provider-preset-note'),
  providerId: $('#provider-id'),
  providerName: $('#provider-name'),
  providerBaseUrl: $('#provider-base-url'),
  providerApiKey: $('#provider-api-key'),
  providerModels: $('#provider-models'),
  providerContext: $('#provider-context'),
  providerMaxTokens: $('#provider-max-tokens'),
  providerHeaders: $('#provider-headers'),
  providerFetchModels: $('#provider-fetch-models'),
  providerCancel: $('#provider-cancel'),
  providerList: $('#provider-list'),
  providerPresets: $('#provider-presets'),
  pluginCatalog: $('#plugin-catalog'),
  addMcpBtn: $('#add-mcp-btn'),
  builtinTools: $('#builtin-tools'),
  mcpFormWrap: $('#mcp-form-wrap'),
  mcpForm: $('#mcp-form'),
  mcpFormTitle: $('#mcp-form-title'),
  mcpId: $('#mcp-id'),
  mcpName: $('#mcp-name'),
  mcpCommand: $('#mcp-command'),
  mcpArgs: $('#mcp-args'),
  mcpEnv: $('#mcp-env'),
  mcpCwd: $('#mcp-cwd'),
  mcpEnabled: $('#mcp-enabled'),
  mcpCancel: $('#mcp-cancel'),
  mcpList: $('#mcp-list'),
  addAutomationBtn: $('#add-automation-btn'),
  automationFormWrap: $('#automation-form-wrap'),
  automationForm: $('#automation-form'),
  automationFormTitle: $('#automation-form-title'),
  automationId: $('#automation-id'),
  automationName: $('#automation-name'),
  automationInterval: $('#automation-interval'),
  automationPrompt: $('#automation-prompt'),
  automationProvider: $('#automation-provider'),
  automationModel: $('#automation-model'),
  automationEnabled: $('#automation-enabled'),
  automationCancel: $('#automation-cancel'),
  automationList: $('#automation-list'),
  addTemplateBtn: $('#add-template-btn'),
  templateFormWrap: $('#template-form-wrap'),
  templateForm: $('#template-form'),
  templateFormTitle: $('#template-form-title'),
  templateId: $('#template-id'),
  templateName: $('#template-name'),
  templateDescription: $('#template-description'),
  templatePrompt: $('#template-prompt'),
  templateCancel: $('#template-cancel'),
  templateList: $('#template-list'),
  refreshArtifactsBtn: $('#refresh-artifacts-btn'),
  artifactList: $('#artifact-list'),
  modal: $('#modal'),
  modalBackdrop: $('#modal-backdrop'),
  modalTitle: $('#modal-title'),
  modalBody: $('#modal-body'),
  modalClose: $('#modal-close'),
  toastRoot: $('#toast-root'),
};

const state = {
  panel: null,
  view: 'chat',
  providers: [],
  providerPresets: [],
  sessions: [],
  currentSessionId: null,
  currentSession: null,
  messages: [],
  context: null,
  mcpServers: [],
  builtinTools: [],
  pluginCatalog: [],
  automations: [],
  templates: [],
  artifacts: [],
  streaming: false,
  abortController: null,
  liveAssistant: null,
  liveToolCards: new Map(),
  editingProviderId: null,
  editingMcpId: null,
  editingAutomationId: null,
  editingTemplateId: null,
};

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeButton(text, className, handler) {
  const button = createEl('button', className, text);
  button.type = 'button';
  if (handler) button.addEventListener('click', handler);
  return button;
}

function guard(handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      if (error?.code === 'unauthorized') return;
      toast(error?.message || '操作失败', 'error');
    }
  };
}

function toast(message, type = '') {
  const node = createEl('div', `toast ${type}`.trim(), message);
  els.toastRoot.append(node);
  setTimeout(() => node.remove(), 4500);
}

function isNearBottom() {
  const el = els.messageList;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}

function scrollToBottom() {
  els.messageList.scrollTop = els.messageList.scrollHeight;
}

function formatJsonLike(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return value;
    }
  }
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function api(path, options = {}) {
  const { method = 'GET', body, headers = {} } = options;
  const init = { method, credentials: 'same-origin', headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  let data = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    data = await response.json().catch(() => ({}));
  } else {
    const text = await response.text().catch(() => '');
    data = text ? { message: text } : {};
  }
  if (response.status === 401) {
    showLogin('登录已过期，请重新登录');
    const error = new Error('登录已过期，请重新登录');
    error.code = 'unauthorized';
    throw error;
  }
  if (!response.ok) {
    throw new Error(data?.error || data?.message || `请求失败（HTTP ${response.status}）`);
  }
  return data;
}

function abortStreaming() {
  if (state.abortController) {
    state.abortController.abort();
  }
}

function resetData() {
  abortStreaming();
  state.view = 'chat';
  state.providers = [];
  state.providerPresets = [];
  state.sessions = [];
  state.currentSessionId = null;
  state.currentSession = null;
  state.messages = [];
  state.context = null;
  state.mcpServers = [];
  state.builtinTools = [];
  state.pluginCatalog = [];
  state.automations = [];
  state.templates = [];
  state.artifacts = [];
  state.streaming = false;
  state.abortController = null;
  state.liveAssistant = null;
  state.liveToolCards.clear();
  state.editingProviderId = null;
  state.editingMcpId = null;
  state.editingAutomationId = null;
  state.editingTemplateId = null;
  els.sessionList.replaceChildren();
  els.messageList.replaceChildren();
  els.providerList?.replaceChildren?.();
  els.providerPresets?.replaceChildren?.();
  els.mcpList?.replaceChildren?.();
  els.builtinTools?.replaceChildren?.();
  els.pluginCatalog?.replaceChildren?.();
  els.automationList?.replaceChildren?.();
  els.templateList?.replaceChildren?.();
  els.artifactList?.replaceChildren?.();
  els.modal.classList.add('hidden');
}

function showLogin(message = '') {
  resetData();
  els.app.classList.add('hidden');
  els.loginView.classList.remove('hidden');
  els.loginError.textContent = message || '';
  setTimeout(() => els.loginPassword.focus(), 30);
}

function showApp() {
  els.loginView.classList.add('hidden');
  els.app.classList.remove('hidden');
  if (state.panel) {
    els.panelVersion.textContent = `${state.panel.name || 'Trae AI工作台'} v${state.panel.version || ''}`;
  }
  setView('chat');
}

async function bootstrap() {
  try {
    const response = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) {
      showLogin();
      return;
    }
    if (!response.ok) throw new Error('面板服务不可用');
    const data = await response.json();
    state.panel = data.panel;
    showApp();
    await loadInitial();
  } catch (error) {
    showLogin(error?.message || '无法连接面板服务');
  }
}

async function loadInitial() {
  if (state.panel) {
    els.panelVersion.textContent = `${state.panel.name || 'Trae AI工作台'} v${state.panel.version || ''}`;
  }
  renderMcpConnectionInfo();
  renderTraeOfficialLink();
  const results = await Promise.allSettled([
    loadProviders(),
    loadProviderPresets(),
    loadSessions(),
    loadMcp(),
    loadBuiltinTools(),
    loadPluginCatalog(),
    loadAutomations(),
    loadTemplates(),
    loadArtifacts(),
  ]);
  if (els.app.classList.contains('hidden')) return;
  for (const result of results) {
    if (result.status === 'rejected' && result.reason?.code !== 'unauthorized') {
      toast(result.reason?.message || '加载数据失败', 'error');
    }
  }
  if (state.sessions.length > 0) {
    if (!state.currentSessionId) {
      await selectSession(state.sessions[0].id, false);
    }
  } else {
    renderEmptyChat();
  }
}

function renderMcpConnectionInfo() {
  const mcp = state.panel?.mcp;
  if (!mcp) return;
  const httpUrl = $('#mcp-http-url');
  const sseUrl = $('#mcp-sse-url');
  if (httpUrl) httpUrl.textContent = mcp.url || '';
  if (sseUrl) sseUrl.textContent = mcp.sseUrl || '';
}

function renderTraeOfficialLink() {
  if (!els.traeOfficialLink) return;
  els.traeOfficialLink.href = state.panel?.traeUrl || 'https://work.trae.cn/';
}

async function loadProviders() {
  const data = await api('/api/providers');
  state.providers = data.providers || [];
  renderProviderList();
  renderModelSelect();
  if (els.automationFormWrap && !els.automationFormWrap.classList.contains('hidden')) {
    renderAutomationProviderSelect(els.automationProvider.value, els.automationModel.value);
  }
}

async function loadProviderPresets() {
  const data = await api('/api/providers/presets');
  state.providerPresets = data.presets || [];
  renderProviderPresets();
}

function renderProviderPresets() {
  if (!els.providerPresets) return;
  els.providerPresets.replaceChildren();
  for (const preset of state.providerPresets) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-title', preset.name));
    if (preset.region) card.append(createEl('div', 'card-sub', `地域：${preset.region}`));
    const base = createEl('div', 'card-sub', 'Base URL 模板：');
    const code = createEl('code', '', preset.base_url);
    base.append(code);
    card.append(base);
    if (preset.api_key_hint) card.append(createEl('div', 'card-sub', `API Key：${preset.api_key_hint}`));
    if (preset.note) card.append(createEl('div', 'card-sub', preset.note));
    const actions = createEl('div', 'card-actions');
    if (preset.console_url) {
      const login = createEl('a', 'btn small primary', '登录官方控制台');
      login.href = preset.console_url;
      login.target = '_blank';
      login.rel = 'noopener noreferrer';
      actions.append(login);
    }
    if (preset.api_key_url && preset.api_key_url !== preset.console_url) {
      const apiKey = createEl('a', 'btn small', 'API Key 管理');
      apiKey.href = preset.api_key_url;
      apiKey.target = '_blank';
      apiKey.rel = 'noopener noreferrer';
      actions.append(apiKey);
    }
    if (preset.docs_url) {
      const docs = createEl('a', 'btn small', '官方文档');
      docs.href = preset.docs_url;
      docs.target = '_blank';
      docs.rel = 'noopener noreferrer';
      actions.append(docs);
    }
    actions.append(makeButton('使用预设', 'btn small', () => openProviderForm(preset)));
    card.append(actions);
    els.providerPresets.append(card);
  }
  const other = createEl('div', 'card');
  other.append(createEl('div', 'card-title', '其他 OpenAI 兼容 Token Plan'));
  other.append(createEl('div', 'card-sub', '只要订阅方案官方提供 OpenAI Chat Completions 兼容 API Key 和 Base URL，都可以手动添加；不支持 Anthropic 原生协议。'));
  const otherActions = createEl('div', 'card-actions');
  otherActions.append(makeButton('手动添加提供商', 'btn small', () => openProviderForm()));
  other.append(otherActions);
  els.providerPresets.append(other);
}

async function loadSessions() {
  const data = await api('/api/sessions');
  state.sessions = data.sessions || [];
  renderSessionList();
}

async function loadMcp() {
  const data = await api('/api/mcp/servers');
  state.mcpServers = data.servers || [];
  renderMcpList();
}

async function loadBuiltinTools() {
  const data = await api('/api/tools');
  state.builtinTools = data.builtin || [];
  renderBuiltinTools();
}

async function loadPluginCatalog() {
  const data = await api('/api/plugins/catalog');
  state.pluginCatalog = data.plugins || [];
  renderPluginCatalog();
}

async function loadAutomations() {
  const data = await api('/api/automations');
  state.automations = data.automations || [];
  renderAutomationList();
}

async function loadTemplates() {
  const data = await api('/api/templates');
  state.templates = data.templates || [];
  renderTemplateList();
}

async function loadArtifacts() {
  const data = await api('/api/artifacts');
  state.artifacts = data.entries || [];
  renderArtifactList(data);
}

function formatBytes(value) {
  if (value === null || value === undefined) return '';
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  if (number < 1024) return `${number} B`;
  if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
  return `${(number / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function renderPluginCatalog() {
  els.pluginCatalog.replaceChildren();
  if (state.pluginCatalog.length === 0) {
    els.pluginCatalog.append(createEl('div', 'card-sub', '没有可用的本地插件。'));
    return;
  }
  for (const plugin of state.pluginCatalog) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-title', plugin.name));
    card.append(createEl('div', 'card-sub', plugin.description || ''));
    const tools = Array.isArray(plugin.tools) && plugin.tools.length > 0 ? ` · 工具：${plugin.tools.join('、')}` : '';
    card.append(createEl('div', 'card-sub', `${plugin.type === 'builtin' ? '内置' : 'MCP'} · ${plugin.installed ? '已安装' : '未安装'}${tools}`));
    const actions = createEl('div', 'card-actions');
    if (plugin.type === 'mcp' && !plugin.installed && plugin.install) {
      actions.append(makeButton('安装到面板', 'btn small primary', guard(async () => {
        await api('/api/mcp/servers', { method: 'POST', body: plugin.install });
        await Promise.all([loadMcp(), loadPluginCatalog()]);
        toast(`已安装 ${plugin.name}`, 'ok');
      })));
    } else {
      actions.append(createEl('span', 'pill', plugin.installed ? '已就绪' : '未安装'));
    }
    card.append(actions);
    els.pluginCatalog.append(card);
  }
}

function renderAutomationProviderSelect(selectedProviderId, selectedModel) {
  if (!els.automationProvider || !els.automationModel) return;
  els.automationProvider.replaceChildren();
  if (state.providers.length === 0) {
    const option = createEl('option', '', '请先添加模型供应商');
    option.value = '';
    option.disabled = true;
    option.selected = true;
    els.automationProvider.append(option);
    els.automationModel.replaceChildren();
    const empty = createEl('option', '', '（无模型）');
    empty.value = '';
    empty.disabled = true;
    empty.selected = true;
    els.automationModel.append(empty);
    return;
  }
  for (const provider of state.providers) {
    const option = createEl('option', '', provider.name || '未命名供应商');
    option.value = provider.id;
    if (provider.id === selectedProviderId) option.selected = true;
    els.automationProvider.append(option);
  }
  if (!selectedProviderId || !state.providers.some((provider) => provider.id === selectedProviderId)) {
    els.automationProvider.value = state.providers[0].id;
  }
  renderAutomationModelSelect(els.automationProvider.value, selectedModel);
}

function renderAutomationModelSelect(providerId, selectedModel) {
  if (!els.automationModel) return;
  els.automationModel.replaceChildren();
  const provider = state.providers.find((item) => item.id === providerId) || state.providers[0];
  const models = Array.isArray(provider?.models) ? provider.models : [];
  if (models.length === 0) {
    const option = createEl('option', '', '（无模型）');
    option.value = '';
    option.disabled = true;
    option.selected = true;
    els.automationModel.append(option);
    return;
  }
  for (const model of models) {
    const option = createEl('option', '', model);
    option.value = model;
    if (model === selectedModel) option.selected = true;
    els.automationModel.append(option);
  }
  if (selectedModel && models.includes(selectedModel)) els.automationModel.value = selectedModel;
  else els.automationModel.value = models[0];
}

function openAutomationForm(automation = null) {
  if (state.providers.length === 0) {
    toast('请先添加模型供应商', 'error');
    setView('providers');
    openProviderForm();
    return;
  }
  state.editingAutomationId = automation?.id || null;
  els.automationFormTitle.textContent = automation ? '编辑自动化' : '添加自动化';
  els.automationId.value = automation?.id || '';
  els.automationName.value = automation?.name || '';
  els.automationInterval.value = automation?.interval_minutes || 60;
  els.automationPrompt.value = automation?.prompt || '';
  els.automationEnabled.checked = automation ? automation.enabled !== false : true;
  renderAutomationProviderSelect(automation?.provider_id || state.providers[0].id, automation?.model || null);
  els.automationFormWrap.classList.remove('hidden');
  els.automationName.focus();
}

function closeAutomationForm() {
  state.editingAutomationId = null;
  els.automationFormWrap.classList.add('hidden');
  els.automationForm.reset();
}

function renderAutomationList() {
  els.automationList.replaceChildren();
  if (state.automations.length === 0) {
    els.automationList.append(createEl('div', 'card-sub', '还没有自动化任务。点击“添加自动化”创建本地定时任务。'));
    return;
  }
  for (const automation of state.automations) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-title', automation.name));
    const provider = state.providers.find((item) => item.id === automation.provider_id);
    const statusText = automation.last_status === 'success' ? '上次成功'
      : automation.last_status === 'error' ? '上次失败'
        : automation.last_status === 'running' ? '运行中'
          : '尚未运行';
    card.append(createEl('div', 'card-sub', `每 ${automation.interval_minutes} 分钟 · ${provider?.name || '供应商不可用'} / ${automation.model || '无模型'} · ${statusText}${automation.enabled ? '' : ' · 已停用'}`));
    card.append(createEl('div', 'card-sub', automation.prompt || ''));
    card.append(createEl('div', 'card-sub', `下次运行：${formatTime(automation.next_run_at)} · 上次运行：${formatTime(automation.last_run_at)}`));
    if (automation.last_error) card.append(createEl('div', 'card-sub', `错误：${automation.last_error}`));
    const actions = createEl('div', 'card-actions');
    actions.append(makeButton('立即运行', 'btn small primary', guard(async () => {
      await api(`/api/automations/${encodeURIComponent(automation.id)}/run`, { method: 'POST' });
      toast('已开始运行，稍后刷新列表', 'ok');
      setTimeout(() => loadAutomations().catch(() => {}), 2500);
    })));
    if (automation.last_session_id) {
      actions.append(makeButton('查看结果', 'btn small', guard(async () => {
        await loadSessions();
        await selectSession(automation.last_session_id);
      })));
    }
    actions.append(makeButton(automation.enabled ? '停用' : '启用', 'btn small', guard(async () => {
      await api(`/api/automations/${encodeURIComponent(automation.id)}`, {
        method: 'PATCH',
        body: { enabled: !automation.enabled },
      });
      await loadAutomations();
      toast(automation.enabled ? '自动化已停用' : '自动化已启用', 'ok');
    })));
    actions.append(makeButton('编辑', 'btn small', () => openAutomationForm(automation)));
    actions.append(makeButton('删除', 'btn small danger', guard(async () => {
      if (!window.confirm(`删除自动化“${automation.name}”？`)) return;
      await api(`/api/automations/${encodeURIComponent(automation.id)}`, { method: 'DELETE' });
      await loadAutomations();
      toast('自动化已删除', 'ok');
    })));
    card.append(actions);
    els.automationList.append(card);
  }
}

function openTemplateForm(template = null) {
  state.editingTemplateId = template?.id || null;
  els.templateFormTitle.textContent = template ? '编辑模板' : '添加模板';
  els.templateId.value = template?.id || '';
  els.templateName.value = template?.name || '';
  els.templateDescription.value = template?.description || '';
  els.templatePrompt.value = template?.prompt || '';
  els.templateFormWrap.classList.remove('hidden');
  els.templateName.focus();
}

function closeTemplateForm() {
  state.editingTemplateId = null;
  els.templateFormWrap.classList.add('hidden');
  els.templateForm.reset();
}

function renderTemplateList() {
  els.templateList.replaceChildren();
  if (state.templates.length === 0) {
    els.templateList.append(createEl('div', 'card-sub', '还没有模板。点击“添加模板”保存可复用的系统提示词。'));
    return;
  }
  for (const template of state.templates) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-title', template.name));
    if (template.description) card.append(createEl('div', 'card-sub', template.description));
    const preview = template.prompt.length > 320 ? `${template.prompt.slice(0, 320)}…` : template.prompt;
    card.append(createEl('div', 'card-sub', preview));
    const actions = createEl('div', 'card-actions');
    actions.append(makeButton('使用模板', 'btn small primary', guard(async () => {
      if (state.providers.length === 0) {
        toast('请先添加模型供应商', 'error');
        setView('providers');
        openProviderForm();
        return;
      }
      const data = await api('/api/sessions', {
        method: 'POST',
        body: { title: template.name, system_prompt: template.prompt, tools_enabled: 1 },
      });
      await loadSessions();
      await selectSession(data.session.id);
      setView('chat');
      toast('已按模板新建任务', 'ok');
    })));
    actions.append(makeButton('编辑', 'btn small', () => openTemplateForm(template)));
    actions.append(makeButton('删除', 'btn small danger', guard(async () => {
      if (!window.confirm(`删除模板“${template.name}”？`)) return;
      await api(`/api/templates/${encodeURIComponent(template.id)}`, { method: 'DELETE' });
      await loadTemplates();
      toast('模板已删除', 'ok');
    })));
    card.append(actions);
    els.templateList.append(card);
  }
}

function renderArtifactList(data = {}) {
  els.artifactList.replaceChildren();
  if (state.artifacts.length === 0) {
    els.artifactList.append(createEl('div', 'card-sub', '工作区还没有产物。让 Agent 用 write_file 写文件后会出现在这里。'));
    return;
  }
  for (const entry of state.artifacts) {
    const row = createEl('div', 'artifact-row');
    const name = createEl('div', 'artifact-name', `${entry.type === 'dir' ? '📁 ' : '📄 '}${entry.path}`);
    const meta = createEl('div', 'artifact-meta', entry.type === 'dir' ? '目录' : `${formatBytes(entry.size)} · ${formatTime(entry.mtime)}`);
    row.append(name, meta);
    if (entry.type === 'file') {
      const link = createEl('a', 'btn small', '下载');
      link.href = `/api/artifacts/file?path=${encodeURIComponent(entry.path)}`;
      link.setAttribute('download', '');
      row.append(link);
    }
    els.artifactList.append(row);
  }
  if (data.truncated) {
    els.artifactList.append(createEl('div', 'card-sub', '文件超过 1000 个，仅显示前 1000 项。'));
  }
}

async function loadSession(id) {
  const data = await api(`/api/sessions/${encodeURIComponent(id)}`);
  state.currentSessionId = data.session.id;
  state.currentSession = data.session;
  state.messages = data.messages || [];
  state.context = data.context || null;
  renderChatHeader();
  renderMessages();
  renderModelSelect();
  renderToolsToggle();
  updateContextInfo();
  renderSessionList();
}

async function selectSession(id, changeView = true) {
  if (state.streaming) {
    toast('正在生成中，请先停止当前回复', 'error');
    return;
  }
  state.currentSessionId = id;
  renderSessionList();
  try {
    await loadSession(id);
    if (changeView) setView('chat');
  } catch (error) {
    if (error?.code === 'unauthorized') return;
    state.currentSessionId = null;
    state.currentSession = null;
    renderEmptyChat();
    toast(error?.message || '加载任务失败', 'error');
  }
}

async function deleteSession(id) {
  if (state.streaming) {
    toast('正在生成中，不能删除当前任务', 'error');
    return;
  }
  const session = state.sessions.find((item) => item.id === id);
  if (!window.confirm(`删除任务“${session?.title || '新任务'}”？`)) return;
  await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const wasCurrent = state.currentSessionId === id;
  if (wasCurrent) {
    state.currentSessionId = null;
    state.currentSession = null;
    state.messages = [];
    state.context = null;
  }
  await loadSessions();
  if (wasCurrent) {
    if (state.sessions.length > 0) {
      await selectSession(state.sessions[0].id, false);
    } else {
      renderEmptyChat();
    }
  }
  toast('任务已删除', 'ok');
}

function renderSessionList() {
  els.sessionList.replaceChildren();
  for (const session of state.sessions) {
    const item = createEl('div', `session-item${session.id === state.currentSessionId ? ' active' : ''}`);
    item.dataset.id = session.id;
    item.addEventListener('click', () => selectSession(session.id));
    const title = createEl('span', 'session-title', session.title || '新任务');
    title.title = session.title || '';
    title.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      renameSession(session.id);
    });
    const remove = makeButton('×', 'link-btn session-delete', (event) => {
      event.stopPropagation();
      guard(deleteSession)(session.id);
    });
    remove.title = '删除任务';
    item.append(title, remove);
    els.sessionList.append(item);
  }
}

function renderEmptyChat() {
  state.currentSession = null;
  state.messages = [];
  state.context = null;
  els.chatTitle.textContent = '未选择任务';
  els.messageList.replaceChildren();
  const empty = createEl('div', 'empty-state', '还没有任务。点击左侧“新建任务”开始。\n提示：先到“模型供应商”里添加至少一个 OpenAI 兼容 API。');
  els.messageList.append(empty);
  renderModelSelect();
  renderToolsToggle();
  renderChatHeader();
  updateContextInfo();
  renderSessionList();
}

function renderChatHeader() {
  const session = state.currentSession;
  els.chatTitle.textContent = session?.title || '未选择任务';
  els.renameSessionBtn.disabled = !session || state.streaming;
  els.modelSelect.disabled = !session || state.streaming;
  els.toolsToggle.disabled = !session || state.streaming;
  els.systemPromptBtn.disabled = !session || state.streaming;
  els.clearContextBtn.disabled = !session || state.streaming;
  els.newSessionBtn.disabled = state.streaming;
  els.messageInput.disabled = !session;
  els.sendBtn.disabled = !session;
  els.sendBtn.textContent = state.streaming ? '停止' : '发送';
}

function renderModelSelect() {
  els.modelSelect.replaceChildren();
  if (state.providers.length === 0) {
    const option = createEl('option', '', '请先添加模型供应商');
    option.value = '';
    option.disabled = true;
    option.selected = true;
    els.modelSelect.append(option);
    els.modelSelect.disabled = true;
    return;
  }
  const session = state.currentSession;
  if (!session || !session.provider_id || !session.model) {
    const option = createEl('option', '', '请选择模型');
    option.value = '';
    option.disabled = true;
    option.selected = true;
    els.modelSelect.append(option);
  }
  let found = false;
  for (const provider of state.providers) {
    const group = document.createElement('optgroup');
    group.label = provider.name || '未命名提供商';
    const models = Array.isArray(provider.models) ? provider.models : [];
    for (const model of models) {
      const option = document.createElement('option');
      option.value = JSON.stringify({ provider_id: provider.id, model });
      option.textContent = model;
      if (session?.provider_id === provider.id && session?.model === model) {
        option.selected = true;
        found = true;
      }
      group.append(option);
    }
    if (models.length === 0) {
      const option = createEl('option', '', '（无模型）');
      option.disabled = true;
      option.value = '';
      group.append(option);
    }
    els.modelSelect.append(group);
  }
  if (session && !found && (session.provider_id || session.model)) {
    const option = createEl('option', '', '当前模型不可用');
    option.value = '';
    option.disabled = true;
    option.selected = true;
    els.modelSelect.prepend(option);
  }
  els.modelSelect.disabled = !session || state.streaming;
}

function renderToolsToggle() {
  els.toolsToggle.checked = Boolean(state.currentSession?.tools_enabled);
  els.toolsToggle.disabled = !state.currentSession || state.streaming;
}

function updateContextInfo() {
  if (!state.currentSession) {
    els.contextInfo.textContent = '';
    return;
  }
  if (!state.context) {
    els.contextInfo.textContent = '尚未选择模型供应商';
    return;
  }
  const parts = [
    `上下文约 ${state.context.estimatedTokens ?? 0} / ${state.context.contextWindow ?? 0} tokens`,
  ];
  if (state.context.toolCount !== undefined) parts.push(`工具 ${state.context.toolCount} 个`);
  if (state.context.trimmed) parts.push('发送时会裁剪较早消息');
  if (state.streaming) parts.push('生成中…');
  els.contextInfo.textContent = parts.join(' · ');
}

function renderMessages() {
  els.messageList.replaceChildren();
  if (state.messages.length === 0) {
    const empty = createEl('div', 'empty-state', '输入消息开始任务。可在输入框左侧切换模型与审批模式。');
    els.messageList.append(empty);
    return;
  }
  for (const message of state.messages) {
    els.messageList.append(renderMessage(message));
  }
  scrollToBottom();
}

function renderMessage(message) {
  const meta = message.meta || {};
  if (message.role === 'user') {
    const wrap = createEl('div', 'message user');
    const atts = Array.isArray(meta.attachments) ? meta.attachments : [];
    if (atts.length > 0) {
      const box = createEl('div', 'attach-chips');
      for (const a of atts) {
        const url = '/api/artifacts/file?path=' + encodeURIComponent('uploads/' + a.id + '__' + a.name);
        const chip = createEl('span', 'attach-chip');
        if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(a.ext)) {
          const img = createEl('img', 'attach-thumb');
          img.src = url;
          img.alt = a.name;
          img.title = a.name;
          img.loading = 'lazy';
          chip.append(img);
        } else {
          chip.append(document.createTextNode('\u{1F4CE} ' + a.name));
        }
        box.append(chip);
      }
      wrap.append(box);
    }
    if (message.content) wrap.append(createEl('div', 'bubble', message.content));
    return wrap;
  }
  if (message.role === 'assistant') {
    const wrap = createEl('div', `message assistant${meta.error ? ' error' : ''}`);
    if (meta.reasoning) {
      const details = createEl('details', 'reasoning');
      details.append(createEl('summary', '', '思考'));
      details.append(createEl('div', 'reasoning-content', meta.reasoning));
      wrap.append(details);
    }
    if (message.content) {
      const content = createEl('div', 'message-content');
      content.innerHTML = renderMarkdown(message.content);
      wrap.append(content);
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      for (const call of message.tool_calls) {
        const details = createEl('details', 'tool-call');
        details.append(createEl('summary', '', `工具调用 · ${call.function?.name || '未知工具'}`));
        details.append(createEl('pre', '', formatJsonLike(call.function?.arguments || '{}')));
        wrap.append(details);
      }
    }
    if (meta.error) {
      wrap.append(createEl('div', 'error-text', `生成中断：${meta.error}`));
    }
    if (meta.finish_reason === 'length') {
      wrap.append(createEl('div', 'meta-line', '输出达到长度上限'));
    }
    if (!message.content && !meta.error && !(message.tool_calls?.length)) {
      wrap.append(createEl('div', 'meta-line', '（空回复）'));
    }
    return wrap;
  }
  if (message.role === 'tool') {
    const wrap = createEl('div', 'message tool');
    const card = createEl('div', `tool-result${meta.ok === false ? ' error' : ''}`);
    const head = createEl('div', 'tool-result-head');
    head.append(createEl('strong', '', `工具结果 · ${message.name || '工具'}`));
    head.append(createEl('span', 'badge', meta.ok === false ? '失败' : '完成'));
    card.append(head);
    card.append(createEl('pre', '', formatJsonLike(message.content || '')));
    wrap.append(card);
    return wrap;
  }
  return createEl('div', 'message assistant', message.content || '');
}

function renderProviderList() {
  els.providerList.replaceChildren();
  if (state.providers.length === 0) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-sub', '还没有模型供应商。点击右上角“添加提供商”。'));
    els.providerList.append(card);
    return;
  }
  for (const provider of state.providers) {
    const card = createEl('div', 'card');
    const head = createEl('div', 'card-head');
    head.append(createEl('div', 'card-title', provider.name || '未命名提供商'));
    const badges = createEl('div', 'card-actions');
    badges.append(createEl('span', `badge ${provider.has_api_key ? 'ok' : 'warn'}`, provider.has_api_key ? '有 Key' : '无 Key'));
    head.append(badges);
    card.append(head);
    card.append(createEl('div', 'card-sub', provider.base_url || ''));
    card.append(createEl('div', 'card-sub', `上下文 ${provider.context_window} tokens · 最大输出 ${provider.max_tokens} tokens${provider.api_key_preview ? ` · Key ${provider.api_key_preview}` : ''}`));
    const pills = createEl('div', 'pill-list');
    const models = Array.isArray(provider.models) ? provider.models : [];
    for (const model of models.slice(0, 8)) pills.append(createEl('span', 'pill', model));
    if (models.length > 8) pills.append(createEl('span', 'pill', `+${models.length - 8}`));
    if (models.length === 0) pills.append(createEl('span', 'pill', '未配置模型'));
    card.append(pills);
    const actions = createEl('div', 'card-actions');
    actions.append(makeButton('编辑', 'btn small', () => openProviderForm(provider)));
    const fetchButton = makeButton('获取模型', 'btn small', guard(async () => {
      fetchButton.disabled = true;
      const original = fetchButton.textContent;
      fetchButton.textContent = '获取中…';
      try {
        const models = await fetchModelsForProvider(provider.id);
        openProviderForm(provider);
        els.providerModels.value = models.join('\n');
        toast(`获取到 ${models.length} 个模型，保存后生效`, 'ok');
      } finally {
        fetchButton.disabled = false;
        fetchButton.textContent = original;
      }
    }));
    actions.append(fetchButton);
    actions.append(makeButton('删除', 'btn small danger', guard(() => deleteProvider(provider))));
    card.append(actions);
    els.providerList.append(card);
  }
}

function renderBuiltinTools() {
  els.builtinTools.replaceChildren();
  if (state.builtinTools.length === 0) {
    els.builtinTools.append(createEl('div', 'card-sub', '没有内置工具。'));
    return;
  }
  for (const tool of state.builtinTools) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-title', tool.name));
    card.append(createEl('div', 'card-sub', tool.description || ''));
    els.builtinTools.append(card);
  }
}

function renderMcpList() {
  els.mcpList.replaceChildren();
  if (state.mcpServers.length === 0) {
    const card = createEl('div', 'card');
    card.append(createEl('div', 'card-sub', '还没有 MCP 服务器。可以添加 stdio MCP 服务器，让它提供的工具出现在任务中。'));
    els.mcpList.append(card);
    return;
  }
  const labels = {
    ready: ['就绪', 'ok'],
    starting: ['启动中', 'warn'],
    stopping: ['停止中', 'warn'],
    error: ['错误', 'error'],
    stopped: ['已停止', 'warn'],
    disabled: ['已禁用', ''],
  };
  for (const server of state.mcpServers) {
    const [label, badgeClass] = labels[server.status] || [server.status || '未知', ''];
    const card = createEl('div', 'card');
    const head = createEl('div', 'card-head');
    head.append(createEl('div', 'card-title', server.name || '未命名 MCP'));
    head.append(createEl('span', `badge ${badgeClass}`.trim(), label));
    card.append(head);
    card.append(createEl('div', 'card-sub', `${server.command || ''} ${Array.isArray(server.args) ? server.args.join(' ') : ''}`));
    if (server.error) card.append(createEl('div', 'form-error', server.error));
    const tools = Array.isArray(server.tools) ? server.tools : [];
    const pills = createEl('div', 'pill-list');
    for (const tool of tools) pills.append(createEl('span', 'pill', tool.name));
    if (tools.length === 0) pills.append(createEl('span', 'pill', '无工具'));
    card.append(pills);
    if (Array.isArray(server.logs) && server.logs.length > 0) {
      const details = createEl('details', 'log-details');
      details.append(createEl('summary', '', `日志（${server.logs.length} 行）`));
      details.append(createEl('pre', '', server.logs.slice(-30).join('\n')));
      card.append(details);
    }
    const actions = createEl('div', 'card-actions');
    const reconnect = makeButton('重连', 'btn small', guard(async () => {
      reconnect.disabled = true;
      reconnect.textContent = '重连中…';
      try {
        await api(`/api/mcp/servers/${encodeURIComponent(server.id)}/reconnect`, { method: 'POST' });
        await loadMcp();
        toast('已重连', 'ok');
      } finally {
        reconnect.disabled = false;
        reconnect.textContent = '重连';
      }
    }));
    reconnect.disabled = !server.enabled;
    actions.append(reconnect);
    actions.append(makeButton('编辑', 'btn small', () => openMcpForm(server)));
    actions.append(makeButton('删除', 'btn small danger', guard(async () => {
      if (!window.confirm(`删除 MCP 服务器“${server.name || ''}”？`)) return;
      await api(`/api/mcp/servers/${encodeURIComponent(server.id)}`, { method: 'DELETE' });
      await loadMcp();
      toast('MCP 服务器已删除', 'ok');
    })));
    card.append(actions);
    els.mcpList.append(card);
  }
}

function openProviderForm(provider = null) {
  const isEdit = Boolean(provider?.id);
  const isPreset = Boolean(provider && !provider.id && provider.base_url);
  state.editingProviderId = provider?.id || null;
  els.providerId.value = provider?.id || '';
  els.providerName.value = provider?.name || '';
  els.providerBaseUrl.value = provider?.base_url || '';
  els.providerApiKey.value = '';
  els.providerApiKey.placeholder = provider?.has_api_key
    ? '已保存，留空保持不变'
    : provider?.api_key_hint || '输入 API Key';
  els.providerModels.value = Array.isArray(provider?.models) ? provider.models.join('\n') : '';
  els.providerContext.value = provider?.context_window || 128000;
  els.providerMaxTokens.value = provider?.max_tokens || 4096;
  els.providerHeaders.value = provider?.headers && Object.keys(provider.headers).length > 0
    ? JSON.stringify(provider.headers, null, 2)
    : '';
  els.providerFormTitle.textContent = isEdit ? '编辑供应商' : isPreset ? '添加 Token Plan 供应商' : '添加供应商';
  if (els.providerPresetNote) {
    if (isPreset) {
      const needsWorkspace = String(provider.base_url || '').includes('{WorkspaceId}');
      els.providerPresetNote.textContent = needsWorkspace
        ? '这是 Token Plan 预设：请把 Base URL 中的 {WorkspaceId} 替换为控制台“我的订阅”里的 Workspace ID；API Key 在官方控制台创建/复制。保存后可点该供应商卡片的“获取模型”，或手动填写套餐支持的模型 ID。'
        : '这是 Token Plan 预设：请确认 API Key 与 Base URL 的地域/订阅配套；API Key 在官方控制台创建/复制。保存后可点该供应商卡片的“获取模型”，或手动填写套餐支持的模型 ID。';
      els.providerPresetNote.classList.remove('hidden');
    } else {
      els.providerPresetNote.textContent = '';
      els.providerPresetNote.classList.add('hidden');
    }
  }
  els.providerFetchModels.classList.remove('hidden');
  els.providerFormWrap.classList.remove('hidden');
  els.providerFormWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
  setTimeout(() => els.providerName.focus(), 40);
}

function closeProviderForm() {
  els.providerFormWrap.classList.add('hidden');
  els.providerForm.reset();
  state.editingProviderId = null;
}

async function fetchModelsForProvider(id) {
  const data = await api(`/api/providers/${encodeURIComponent(id)}/test`, { method: 'POST' });
  if (!data.ok) throw new Error(data.error || '获取模型失败');
  return data.models || [];
}

async function deleteProvider(provider) {
  if (!window.confirm(`删除提供商“${provider.name || ''}”？使用它的任务需要重新选择模型。`)) return;
  await api(`/api/providers/${encodeURIComponent(provider.id)}`, { method: 'DELETE' });
  await loadProviders();
  await loadSessions();
  if (state.currentSessionId) {
    await loadSession(state.currentSessionId).catch((error) => {
      if (error?.code !== 'unauthorized') toast(error?.message || '刷新任务失败', 'error');
    });
  }
  toast('提供商已删除', 'ok');
}

function openMcpForm(server = null) {
  state.editingMcpId = server?.id || null;
  els.mcpId.value = server?.id || '';
  els.mcpName.value = server?.name || '';
  els.mcpCommand.value = server?.command || '';
  els.mcpArgs.value = JSON.stringify(server?.args || [], null, 2);
  els.mcpEnv.value = JSON.stringify(server?.env || {}, null, 2);
  els.mcpCwd.value = server?.cwd || '';
  els.mcpEnabled.checked = server ? Boolean(server.enabled) : true;
  els.mcpFormTitle.textContent = server ? '编辑 MCP 服务器' : '添加 MCP 服务器';
  els.mcpFormWrap.classList.remove('hidden');
  els.mcpFormWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
  setTimeout(() => els.mcpName.focus(), 40);
}

function closeMcpForm() {
  els.mcpFormWrap.classList.add('hidden');
  els.mcpForm.reset();
  els.mcpArgs.value = '[]';
  els.mcpEnv.value = '{}';
  els.mcpEnabled.checked = true;
  state.editingMcpId = null;
}

function openModal(title, bodyNode) {
  els.modalTitle.textContent = title;
  els.modalBody.replaceChildren(bodyNode);
  els.modal.classList.remove('hidden');
}

function closeModal() {
  els.modal.classList.add('hidden');
  els.modalBody.replaceChildren();
}

function openTextModal({ title, initial = '', multiline = false, placeholder = '', onSave }) {
  const body = createEl('div');
  const input = multiline ? createEl('textarea') : createEl('input');
  if (!multiline) input.type = 'text';
  input.value = initial;
  input.placeholder = placeholder;
  body.append(input);
  const actions = createEl('div', 'form-actions');
  const save = makeButton('保存', 'btn primary');
  const cancel = makeButton('取消', 'btn', () => closeModal());
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await onSave(input.value);
      closeModal();
    } catch (error) {
      if (error?.code !== 'unauthorized') toast(error?.message || '保存失败', 'error');
    } finally {
      save.disabled = false;
    }
  });
  actions.append(save, cancel);
  body.append(actions);
  openModal(title, body);
  setTimeout(() => input.focus(), 30);
  if (!multiline) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save.click();
      }
    });
  }
}

function openSystemPromptModal() {
  if (!state.currentSession) return;
  openTextModal({
    title: '系统提示词',
    initial: state.currentSession.system_prompt || '',
    multiline: true,
    placeholder: '描述助手的角色、语气和规则……',
    onSave: async (value) => {
      const data = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}`, {
        method: 'PATCH',
        body: { system_prompt: value },
      });
      state.currentSession = data.session;
      toast('系统提示词已保存', 'ok');
    },
  });
}

async function renameSession(id) {
  if (state.streaming) {
    toast('正在生成中，不能重命名任务', 'error');
    return;
  }
  const session = state.sessions.find((item) => item.id === id)
    || (state.currentSession?.id === id ? state.currentSession : null);
  if (!session) return;
  openTextModal({
    title: '重命名任务',
    initial: session.title || '',
    placeholder: '任务名称',
    onSave: async (value) => {
      const title = value.trim();
      if (!title) throw new Error('任务名称不能为空');
      const data = await api(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { title },
      });
      const target = state.sessions.find((item) => item.id === id);
      if (target) target.title = data.session.title;
      if (state.currentSession?.id === id) state.currentSession = data.session;
      renderSessionList();
      renderChatHeader();
      toast('已重命名', 'ok');
    },
  });
}

function setView(view) {
  if (!els.views[view]) return;
  state.view = view;
  for (const item of els.navItems) {
    item.classList.toggle('active', item.dataset.view === view);
  }
  for (const [name, node] of Object.entries(els.views)) {
    node.classList.toggle('hidden', name !== view);
  }
  els.sessionPanel.classList.toggle('hidden', view !== 'chat');
  if (view === 'chat') {
    if (!state.currentSession) renderEmptyChat();
  }
  if (view === 'providers') {
    loadProviders().catch((error) => {
      if (error?.code !== 'unauthorized') toast(error?.message || '刷新提供商失败', 'error');
    });
    loadProviderPresets().catch(() => {});
  }
  if (view === 'plugins') {
    loadMcp().catch((error) => {
      if (error?.code !== 'unauthorized') toast(error?.message || '刷新 MCP 失败', 'error');
    });
    loadBuiltinTools().catch(() => {});
    loadPluginCatalog().catch(() => {});
  }
  if (view === 'automations') {
    loadAutomations().catch((error) => {
      if (error?.code !== 'unauthorized') toast(error?.message || '刷新自动化失败', 'error');
    });
  }
  if (view === 'templates') {
    loadTemplates().catch((error) => {
      if (error?.code !== 'unauthorized') toast(error?.message || '刷新模板失败', 'error');
    });
  }
  if (view === 'artifacts') {
    loadArtifacts().catch((error) => {
      if (error?.code !== 'unauthorized') toast(error?.message || '刷新产物失败', 'error');
    });
  }
}

async function createSession() {
  if (state.streaming) {
    toast('正在生成中，不能新建任务', 'error');
    return;
  }
  if (state.providers.length === 0) {
    toast('请先添加模型供应商', 'error');
    setView('providers');
    openProviderForm();
    return;
  }
  const preferredProvider = state.providers.find((item) => item.id === state.currentSession?.provider_id)
    || state.providers[0];
  const preferredModel = state.currentSession?.provider_id === preferredProvider.id && state.currentSession?.model
    ? state.currentSession.model
    : preferredProvider.models?.[0] || null;
  const data = await api('/api/sessions', {
    method: 'POST',
    body: { provider_id: preferredProvider.id, model: preferredModel },
  });
  await loadSessions();
  await selectSession(data.session.id);
  setView('chat');
}

function handleStreamEvent(event) {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'context') {
    const near = isNearBottom();
    state.context = {
      ...(state.context || {}),
      estimatedTokens: event.estimatedTokens,
      contextWindow: event.contextWindow,
      trimmed: event.trimmed,
      toolCount: event.tools,
    };
    updateContextInfo();
    if (near) scrollToBottom();
    return;
  }
  if (event.type === 'assistant_start') {
    const wrap = createEl('div', 'message assistant');
    const content = createEl('div', 'streaming-text');
    wrap.append(content);
    els.messageList.append(wrap);
    state.liveAssistant = { id: event.id, el: wrap, contentEl: content, reasoningDetails: null, reasoningEl: null };
    scrollToBottom();
    return;
  }
  if (event.type === 'delta') {
    if (!state.liveAssistant) {
      handleStreamEvent({ type: 'assistant_start' });
    }
    const near = isNearBottom();
    state.liveAssistant.contentEl.textContent += event.content || '';
    if (near) scrollToBottom();
    return;
  }
  if (event.type === 'reasoning') {
    if (!state.liveAssistant) {
      handleStreamEvent({ type: 'assistant_start' });
    }
    const assistant = state.liveAssistant;
    if (!assistant.reasoningDetails) {
      const details = createEl('details', 'reasoning');
      details.append(createEl('summary', '', '思考'));
      const content = createEl('div', 'reasoning-content');
      details.append(content);
      assistant.el.insertBefore(details, assistant.contentEl);
      assistant.reasoningDetails = details;
      assistant.reasoningEl = content;
    }
    const near = isNearBottom();
    assistant.reasoningEl.textContent += event.content || '';
    if (near) scrollToBottom();
    return;
  }
  if (event.type === 'assistant_saved') {
    return;
  }
  if (event.type === 'tool_start') {
    const wrap = createEl('div', 'message tool');
    const card = createEl('div', 'tool-result');
    const head = createEl('div', 'tool-result-head');
    const title = createEl('strong', '', `工具调用 · ${event.name || '工具'}`);
    const badge = createEl('span', 'badge', '执行中');
    head.append(title, badge);
    card.append(head);
    const argsText = event.argumentError
      ? `参数解析失败：${event.argumentError}\n${formatJsonLike(event.arguments)}`
      : formatJsonLike(event.arguments || {});
    const pre = createEl('pre', '', argsText);
    card.append(pre);
    wrap.append(card);
    els.messageList.append(wrap);
    state.liveToolCards.set(event.id, { wrap, card, head, title, badge, pre, name: event.name });
    scrollToBottom();
    return;
  }
  if (event.type === 'tool_result') {
    const live = state.liveToolCards.get(event.id);
    if (!live) {
      handleStreamEvent({ type: 'tool_start', id: event.id, name: event.name, arguments: {} });
    }
    const current = state.liveToolCards.get(event.id);
    if (!current) return;
    const near = isNearBottom();
    current.title.textContent = `工具结果 · ${event.name || current.name || '工具'}`;
    current.badge.textContent = event.ok === false ? '失败' : '完成';
    current.badge.className = `badge ${event.ok === false ? 'error' : 'ok'}`;
    current.pre.textContent = event.content || '';
    if (event.ok === false) current.card.classList.add('error');
    else current.card.classList.remove('error');
    if (near) scrollToBottom();
    return;
  }
  if (event.type === 'error') {
    toast(event.message || '生成失败', 'error');
    if (state.liveAssistant) {
      state.liveAssistant.el.append(createEl('div', 'error-text', `生成中断：${event.message || '未知错误'}`));
    }
    return;
  }
  if (event.type === 'done') {
    return;
  }
}

function handleSseBlock(block) {
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return;
  let event;
  try {
    event = JSON.parse(dataLines.join('\n'));
  } catch {
    return;
  }
  handleStreamEvent(event);
}

async function sendMessage(content) {
  if (state.streaming || !state.currentSessionId) return;
  const sessionId = state.currentSessionId;
  const text = content.trim();
  if (!text) return;
  state.messages.push({ role: 'user', content });
  renderMessages();
  els.messageInput.value = '';
  state.streaming = true;
  state.abortController = new AbortController();
  state.liveAssistant = null;
  state.liveToolCards.clear();
  renderChatHeader();
  updateContextInfo();
  let aborted = false;
  let streamError = null;
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ content }),
      signal: state.abortController.signal,
    });
    if (response.status === 401) {
      showLogin('登录已过期，请重新登录');
      return;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data?.error || `发送失败（HTTP ${response.status}）`);
    }
    if (!response.body) throw new Error('服务器没有返回流');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleSseBlock(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleSseBlock(buffer);
  } catch (error) {
    if (error?.name === 'AbortError') {
      aborted = true;
    } else if (error?.code !== 'unauthorized') {
      streamError = error?.message || '发送失败';
    }
  } finally {
    state.streaming = false;
    state.abortController = null;
    state.liveAssistant = null;
    state.liveToolCards.clear();
    if (!els.app.classList.contains('hidden')) {
      renderChatHeader();
      updateContextInfo();
      if (streamError && !els.loginView.classList.contains('hidden')) {
        // login view is shown; do not toast over it
      }
      if (streamError) toast(streamError, 'error');
      if (aborted) toast('已停止生成', 'ok');
      if (state.currentSessionId === sessionId) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        try {
          await loadSessions();
          await loadSession(sessionId);
        } catch (error) {
          if (error?.code !== 'unauthorized') toast(error?.message || '刷新任务失败', 'error');
        }
      }
    }
  }
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  const password = els.loginPassword.value.trim();
  if (!password) {
    els.loginError.textContent = '请输入登录密码';
    return;
  }
  els.loginError.textContent = '';
  const button = els.loginForm.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      els.loginError.textContent = data?.error || (response.status === 429 ? '登录尝试过多，请稍后再试' : '登录失败');
      return;
    }
    els.loginPassword.value = '';
    await bootstrap();
  } catch (error) {
    els.loginError.textContent = error?.message || '无法连接面板服务';
  } finally {
    if (button) button.disabled = false;
  }
}

async function handleLogout() {
  abortStreaming();
  try {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {
    // ignore
  }
  showLogin();
}

function bindEvents() {
  els.loginForm.addEventListener('submit', handleLoginSubmit);
  els.logoutBtn.addEventListener('click', guard(handleLogout));
  for (const item of els.navItems) {
    item.addEventListener('click', () => {
      if (item.dataset.action === 'new-task') {
        guard(createSession)();
        return;
      }
      setView(item.dataset.view);
    });
  }
  els.newSessionBtn.addEventListener('click', guard(createSession));
  els.renameSessionBtn.addEventListener('click', () => {
    if (state.currentSessionId) renameSession(state.currentSessionId);
  });
  els.systemPromptBtn.addEventListener('click', openSystemPromptModal);
  els.clearContextBtn.addEventListener('click', guard(async () => {
    if (!state.currentSessionId || state.streaming) return;
    if (!window.confirm('清空当前任务的全部上下文？')) return;
    await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/clear`, { method: 'POST' });
    await loadSession(state.currentSessionId);
    toast('上下文已清空', 'ok');
  }));
  els.modelSelect.addEventListener('change', guard(async () => {
    if (!state.currentSessionId || !els.modelSelect.value) return;
    let selection;
    try {
      selection = JSON.parse(els.modelSelect.value);
    } catch {
      return;
    }
    const data = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}`, {
      method: 'PATCH',
      body: selection,
    });
    state.currentSession = data.session;
    await loadSession(state.currentSessionId);
  }));
  els.toolsToggle.addEventListener('change', guard(async () => {
    if (!state.currentSessionId) return;
    const data = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}`, {
      method: 'PATCH',
      body: { tools_enabled: els.toolsToggle.checked },
    });
    state.currentSession = data.session;
    await loadSession(state.currentSessionId);
  }));
  els.composer.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    if (state.streaming) {
      abortStreaming();
      return;
    }
    const content = els.messageInput.value;
    if (!content.trim()) return;
    await sendMessage(content);
  }));
  els.messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!state.streaming) els.composer.requestSubmit();
    }
  });
  els.addProviderBtn.addEventListener('click', () => openProviderForm());
  els.providerCancel.addEventListener('click', closeProviderForm);
  els.providerForm.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const headersRaw = els.providerHeaders.value.trim();
    let headers = {};
    if (headersRaw) {
      try {
        headers = JSON.parse(headersRaw);
      } catch {
        throw new Error('自定义请求头必须是合法 JSON');
      }
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
        throw new Error('自定义请求头必须是 JSON 对象');
      }
    }
    const payload = {
      name: els.providerName.value.trim(),
      base_url: els.providerBaseUrl.value.trim(),
      models: els.providerModels.value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean),
      context_window: Number(els.providerContext.value),
      max_tokens: Number(els.providerMaxTokens.value),
      headers,
    };
    const apiKey = els.providerApiKey.value.trim();
    if (apiKey) payload.api_key = apiKey;
    const id = els.providerId.value;
    if (id) {
      await api(`/api/providers/${encodeURIComponent(id)}`, { method: 'PUT', body: payload });
    } else {
      await api('/api/providers', { method: 'POST', body: payload });
    }
    closeProviderForm();
    await loadProviders();
    if (state.currentSessionId) {
      await loadSession(state.currentSessionId).catch((error) => {
        if (error?.code !== 'unauthorized') toast(error?.message || '刷新任务失败', 'error');
      });
    }
    toast('提供商已保存', 'ok');
  }));
  els.providerFetchModels.addEventListener('click', guard(async () => {
    const id = els.providerId.value;
    const headersRaw = els.providerHeaders.value.trim();
    let headers = {};
    if (headersRaw) {
      try {
        headers = JSON.parse(headersRaw);
      } catch {
        throw new Error('自定义请求头必须是合法 JSON');
      }
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
        throw new Error('自定义请求头必须是 JSON 对象');
      }
    }
    const payload = {
      base_url: els.providerBaseUrl.value.trim(),
      api_key: els.providerApiKey.value,
      headers,
    };
    if (id) payload.provider_id = id;
    els.providerFetchModels.disabled = true;
    const original = els.providerFetchModels.textContent;
    els.providerFetchModels.textContent = '获取中…';
    try {
      const data = await api('/api/providers/test', { method: 'POST', body: payload });
      if (!data.ok) throw new Error(data.error || '获取模型失败');
      const models = data.models || [];
      els.providerModels.value = models.join('\n');
      toast(`获取到 ${models.length} 个模型，保存后生效`, 'ok');
    } finally {
      els.providerFetchModels.disabled = false;
      els.providerFetchModels.textContent = original;
    }
  }));
  els.addMcpBtn.addEventListener('click', () => openMcpForm());
  els.mcpCancel.addEventListener('click', closeMcpForm);
  els.mcpForm.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    let args;
    let env;
    try {
      args = JSON.parse(els.mcpArgs.value || '[]');
    } catch {
      throw new Error('参数必须是合法 JSON 数组');
    }
    if (!Array.isArray(args)) throw new Error('参数必须是 JSON 数组');
    try {
      env = JSON.parse(els.mcpEnv.value || '{}');
    } catch {
      throw new Error('环境变量必须是合法 JSON 对象');
    }
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('环境变量必须是 JSON 对象');
    const payload = {
      name: els.mcpName.value.trim(),
      command: els.mcpCommand.value.trim(),
      args,
      env,
      cwd: els.mcpCwd.value.trim() || null,
      enabled: els.mcpEnabled.checked,
    };
    const id = els.mcpId.value;
    const data = id
      ? await api(`/api/mcp/servers/${encodeURIComponent(id)}`, { method: 'PUT', body: payload })
      : await api('/api/mcp/servers', { method: 'POST', body: payload });
    closeMcpForm();
    await loadMcp();
    if (data.server?.status === 'error') {
      toast(`已保存，但启动失败：${data.server.error || '未知错误'}`, 'error');
    } else {
      toast('MCP 服务器已保存', 'ok');
    }
  }));
  els.addAutomationBtn.addEventListener('click', () => openAutomationForm());
  els.automationCancel.addEventListener('click', closeAutomationForm);
  els.automationProvider.addEventListener('change', () => {
    renderAutomationModelSelect(els.automationProvider.value);
  });
  els.automationForm.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const payload = {
      name: els.automationName.value.trim(),
      prompt: els.automationPrompt.value,
      provider_id: els.automationProvider.value,
      model: els.automationModel.value,
      interval_minutes: Number(els.automationInterval.value),
      enabled: els.automationEnabled.checked,
    };
    const id = els.automationId.value;
    if (id) await api(`/api/automations/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload });
    else await api('/api/automations', { method: 'POST', body: payload });
    closeAutomationForm();
    await loadAutomations();
    toast('自动化已保存', 'ok');
  }));
  els.addTemplateBtn.addEventListener('click', () => openTemplateForm());
  els.templateCancel.addEventListener('click', closeTemplateForm);
  els.templateForm.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const payload = {
      name: els.templateName.value.trim(),
      description: els.templateDescription.value.trim(),
      prompt: els.templatePrompt.value,
    };
    const id = els.templateId.value;
    if (id) await api(`/api/templates/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload });
    else await api('/api/templates', { method: 'POST', body: payload });
    closeTemplateForm();
    await loadTemplates();
    toast('模板已保存', 'ok');
  }));
  els.refreshArtifactsBtn.addEventListener('click', guard(loadArtifacts));
  els.modalClose.addEventListener('click', closeModal);
  els.modalBackdrop.addEventListener('click', closeModal);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeModal();
  });
}

bindEvents();
bootstrap();

// 供 sessionui.js 在归档/置顶/复制后刷新任务列表
window.__panelReloadSessions = loadSessions;
