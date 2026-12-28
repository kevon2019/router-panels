// approvui.js —— 按工作区设定审批模式
const $ = (s, r = document) => r.querySelector(s);
const prevFetch = window.fetch.bind(window);
let modes = [];
let globalMode = 'auto';
let byWs = {};
let workspaces = [];
let curWs = null;
let sel = null;
let label = null;

function smallToast(text) {
  const n = document.createElement('div');
  n.textContent = text;
  n.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9999;padding:8px 14px;'
    + 'border-radius:8px;background:#111827;color:#fff;font-size:13px;opacity:.92';
  document.body.append(n);
  setTimeout(() => n.remove(), 2600);
}

function modeOf(ws) {
  if (ws && typeof byWs[ws] === 'string') return byWs[ws];
  return globalMode;
}

function syncSel() {
  if (!sel) return;
  sel.value = modeOf(curWs);
  const w = workspaces.find((x) => x.id === curWs);
  sel.title = w ? `审批模式（工作区：${w.name}）` : '全局审批模式';
  if (label) label.textContent = w ? w.name : '全局';
}
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = ((init && init.method) || 'GET').toUpperCase();
  const res = await prevFetch(input, init);
  if (/\/api\/sessions(\/[^/]+)?$/.test(url) && (method === 'GET' || method === 'POST')) {
    try {
      const j = await res.clone().json();
      const s = j && j.session;
      if (s && s.id) { curWs = s.workspace_id || null; syncSel(); }
    } catch { /* ignore */ }
  }
  return res;
};

async function initApprovalSelect() {
  const actions = $('.chat-actions');
  if (!actions || sel) return;
  let data;
  try {
    const r = await prevFetch('/api/approval', { credentials: 'same-origin' });
    if (!r.ok) return;
    data = await r.json();
  } catch { return; }
  modes = data.modes || [];
  globalMode = data.mode || 'auto';
  byWs = data.byWorkspace || {};
  workspaces = data.workspaces || [];

  sel = document.createElement('select');
  sel.id = 'approval-select';
  sel.className = 'model-select';
  for (const m of modes) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = `🛡 ${m.name}`;
    o.title = m.desc || '';
    sel.append(o);
  }
  label = document.createElement('span');
  label.id = 'approval-label';
  label.style.cssText = 'font-size:11px;color:#6b7280';
  label.textContent = '全局';
  syncSel();
  sel.addEventListener('change', async () => {
    const prev = modeOf(curWs);
    sel.disabled = true;
    try {
      const res = await prevFetch('/api/approval', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(curWs ? { workspace_id: curWs, mode: sel.value } : { mode: sel.value }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || `切换失败（HTTP ${res.status}）`);
      byWs = out.byWorkspace || byWs;
      globalMode = out.mode || globalMode;
      const hit = modes.find((m) => m.id === sel.value);
      smallToast(`审批模式：${hit ? hit.name : sel.value}`);
    } catch (e) {
      sel.value = prev;
      smallToast(e.message || '切换失败');
    } finally {
      sel.disabled = false;
    }
  });

  // __enterGuard：下拉框在表单内，回车可能触发 implicit submit 误发消息
  sel.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); } });
  actions.prepend(sel);
  actions.prepend(label);
}

const timer = setInterval(() => {
  const app = $('#app');
  if (app && !app.classList.contains('hidden')) {
    clearInterval(timer);
    initApprovalSelect();
  }
}, 800);
