// extras.js —— 工作区切换（前端增强，不改 app.js）
const $ = (s, r = document) => r.querySelector(s);

let workspaces = [];
let wsSelect = null;
let curSessionId = null;

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url || '';
  const method = (init?.method || 'GET').toUpperCase();

  // 新建任务时带上工作区
  if (method === 'POST' && /\/api\/sessions$/.test(url) && typeof init?.body === 'string') {
    try {
      const data = JSON.parse(init.body);
      if (!data.workspace_id) data.workspace_id = wsSelect ? wsSelect.value : ((workspaces[0] && workspaces[0].id) || null);
      init = { ...init, body: JSON.stringify(data) };
    } catch { /* 非 JSON 忽略 */ }
  }

  const res = await realFetch(input, init);

  // 会话详情：记住当前会话 + 同步下拉框
  if (method === 'GET' && /\/api\/sessions\/[^/]+$/.test(url)) {
    try {
      const json = await res.clone().json();
      const s = json?.session;
      if (s?.id) {
        curSessionId = s.id;
        const ws = s.workspace_id || 'panel';
        if (wsSelect && [...wsSelect.options].some((o) => o.value === ws)) {
          wsSelect.value = ws;
        }
      }
    } catch { /* ignore */ }
  }
  return res;
};

async function initWorkspaceSelect() {
  try {
    const r = await realFetch('/api/workspaces');
    if (!r.ok) return;
    workspaces = (await r.json()).workspaces || [];
  } catch { return; }
  const actions = $('.chat-actions');
  if (!actions || !workspaces.length) return;
  if (workspaces.length <= 1) return;

  wsSelect = document.createElement('select');
  wsSelect.id = 'ws-select';
  wsSelect.className = 'model-select';
  wsSelect.title = '本任务使用的工作区（文件沙箱）';
  for (const w of workspaces) {
    const o = document.createElement('option');
    o.value = w.id;
    o.textContent = `📁 ${w.name}`;
    wsSelect.append(o);
  }
  wsSelect.value = workspaces[0].id;
  actions.prepend(wsSelect);

  wsSelect.addEventListener('change', async () => {
    if (!curSessionId) return;
    try {
      await realFetch(`/api/sessions/${encodeURIComponent(curSessionId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace_id: wsSelect.value }),
      });
    } catch { /* ignore */ }
  });
}

// 登录后 app 才显示；轮询等 DOM 就绪
const timer = setInterval(() => {
  if ($('#app') && !$('#app').classList.contains('hidden')) {
    clearInterval(timer);
    initWorkspaceSelect();
  }
}, 800);
