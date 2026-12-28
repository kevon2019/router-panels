// sendui.js —— 发送按钮增强：插入对话 / 定时发送
let curSession = null;

const innerFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = ((init && init.method) || 'GET').toUpperCase();
  const res = await innerFetch(input, init);
  if (method === 'GET' && /\/api\/sessions\/[^/?]+$/.test(url)) {
    try {
      const j = await res.clone().json();
      if (j && j.session) curSession = j.session;
    } catch { /* ignore */ }
  }
  return res;
};

function sendToast(text, isErr) {
  const n = document.createElement('div');
  n.textContent = text;
  n.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10001;padding:8px 14px;'
    + 'border-radius:8px;background:' + (isErr ? '#7f1d1d' : '#111827') + ';color:#fff;font-size:13px;opacity:.94';
  document.body.append(n);
  setTimeout(() => n.remove(), 3400);
}

function askMinutes() {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'send-modal';
    const card = document.createElement('div');
    card.className = 'send-modal-card';
    const title = document.createElement('div');
    title.className = 'send-modal-title';
    title.textContent = '定时发送';
    const hint = document.createElement('div');
    hint.className = 'send-modal-hint';
    hint.textContent = '输入间隔分钟数。面板会创建一个自动化任务，按这个间隔把上面的内容发给模型。';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '5';
    input.max = '1440';
    input.value = '60';
    const actions = document.createElement('div');
    actions.className = 'send-modal-actions';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn small primary';
    ok.textContent = '创建';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn small';
    cancel.textContent = '取消';
    const close = (val) => { back.remove(); resolve(val); };
    ok.addEventListener('click', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v) || v < 5 || v > 1440) { sendToast('间隔必须在 5 到 1440 分钟之间（面板限制）', true); return; }
      close(Math.trunc(v));
    });
    cancel.addEventListener('click', () => close(null));
    back.addEventListener('click', (e) => { if (e.target === back) close(null); });
    actions.append(ok, cancel);
    card.append(title, hint, input, actions);
    back.append(card);
    document.body.append(back);
    setTimeout(() => input.focus(), 30);
  });
}

function inputEl() { return document.getElementById('message-input'); }

function clearInput() {
  const el = inputEl();
  if (!el) return;
  el.value = '';
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findSessionItem(id) {
  const nodes = document.querySelectorAll('#session-list [data-id]');
  for (const n of nodes) if (n.dataset.id === id) return n;
  return null;
}

async function doInsert() {
  const el = inputEl();
  const text = el ? el.value.trim() : '';
  if (!text) { sendToast('请先输入内容', true); return; }
  if (!curSession || !curSession.id) { sendToast('请先打开一个任务', true); return; }
  const res = await innerFetch(`/api/sessions/${encodeURIComponent(curSession.id)}/messages/insert`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: text }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `插入失败（HTTP ${res.status}）`);
  clearInput();
  const item = findSessionItem(curSession.id);
  if (item) item.click();
  sendToast('已插入对话（未请求模型）');
}

async function doSchedule() {
  const el = inputEl();
  const text = el ? el.value.trim() : '';
  if (!text) { sendToast('请先输入内容', true); return; }
  if (!curSession || !curSession.provider_id) { sendToast('当前任务没有可用的模型供应商', true); return; }
  const minutes = await askMinutes();
  if (!minutes) return;
  const payload = {
    name: `定时发送：${text.slice(0, 24)}`,
    prompt: text,
    provider_id: curSession.provider_id,
    model: curSession.model,
    interval_minutes: minutes,
    enabled: true,
  };
  const res = await innerFetch('/api/automations', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `创建失败（HTTP ${res.status}）`);
  clearInput();
  sendToast(`已创建定时任务：每 ${minutes} 分钟发送一次`);
}

function buildSendMenu() {
  const sendBtn = document.getElementById('send-btn');
  if (!sendBtn || document.getElementById('send-wrap')) return;

  const wrap = document.createElement('div');
  wrap.id = 'send-wrap';
  const caret = document.createElement('button');
  caret.type = 'button';
  caret.id = 'send-menu-btn';
  caret.className = 'btn small';
  caret.title = '更多发送方式';
  caret.textContent = '▾';
  const menu = document.createElement('div');
  menu.id = 'send-menu';

  const hide = () => menu.classList.remove('open');

  const m1 = document.createElement('button');
  m1.type = 'button';
  m1.className = 'send-menu-item';
  m1.textContent = '插入对话（不请求模型）';
  m1.addEventListener('click', async () => {
    hide();
    try { await doInsert(); } catch (e) { sendToast(e.message || '插入失败', true); }
  });

  const m2 = document.createElement('button');
  m2.type = 'button';
  m2.className = 'send-menu-item';
  m2.textContent = '定时发送…';
  m2.addEventListener('click', async () => {
    hide();
    try { await doSchedule(); } catch (e) { sendToast(e.message || '创建失败', true); }
  });

  menu.append(m1, m2);
  caret.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) hide();
  });

  sendBtn.parentNode.insertBefore(wrap, sendBtn);
  wrap.append(sendBtn, caret, menu);
}

const sendTimer = setInterval(() => {
  const app = document.getElementById('app');
  if (app && !app.classList.contains('hidden') && document.getElementById('send-btn')) {
    clearInterval(sendTimer);
    buildSendMenu();
  }
}, 800);
