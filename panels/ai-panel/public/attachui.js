// attachui.js —— 附件上传（前端增强，不改 app.js）
const $ = (s, r = document) => r.querySelector(s);
const pending = [];
let curSessionId = null;
let wsId = 'panel';
let bar = null;

const realFetch = window.fetch.bind(window);
const prev = window.fetch;
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url || '';
  const method = (init?.method || 'GET').toUpperCase();

  if (method === 'POST' && /\/api\/sessions\/[^/]+\/messages$/.test(url)
      && pending.length && typeof init?.body === 'string') {
    try {
      const data = JSON.parse(init.body);
      data.attachments = pending.map((p) => ({ id: p.id }));
      init = { ...init, body: JSON.stringify(data) };
    } catch { /* ignore */ }
  }

  const res = await prev(input, init);

  if (method === 'POST' && /\/messages$/.test(url) && pending.length) {
    pending.length = 0;
    renderBar();
  }
  if (method === 'GET' && /\/api\/sessions\/[^/]+$/.test(url)) {
    try {
      const s = (await res.clone().json())?.session;
      if (s?.id) { curSessionId = s.id; wsId = s.workspace_id || 'panel'; }
    } catch { /* ignore */ }
  }
  return res;
};
void realFetch;

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function renderBar() {
  if (!bar) return;
  bar.replaceChildren();
  if (!pending.length) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  for (const p of pending) {
    const chip = document.createElement('span');
    chip.style.cssText = 'display:inline-flex;align-items:center;gap:6px;padding:3px 8px;'
      + 'border:1px solid #cbd5e1;border-radius:12px;font-size:12px;background:#f8fafc';
    chip.append(document.createTextNode(`${p.name} (${fmtSize(p.size)})`));
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.style.cssText = 'border:0;background:transparent;cursor:pointer;font-size:14px;line-height:1';
    x.addEventListener('click', () => {
      const i = pending.indexOf(p);
      if (i >= 0) pending.splice(i, 1);
      renderBar();
    });
    chip.append(x);
    bar.append(chip);
  }
}

async function uploadFile(file) {
  const r = await realFetch(`/api/uploads?workspace=${encodeURIComponent(wsId)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    },
    body: file,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || `上传失败（HTTP ${r.status}）`);
  return data.attachment;
}

function initAttachUi() {
  const form = $('#composer');
  if (!form || bar) return;

  bar = document.createElement('div');
  bar.id = 'attach-bar';
  bar.style.cssText = 'display:none;flex-wrap:wrap;gap:6px;padding:6px 0';
  form.parentNode.insertBefore(bar, form);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'attach-btn';
  btn.className = 'btn small';
  btn.textContent = '📎 附件';
  btn.title = '上传图片 / 文档（png jpg pdf txt md docx xlsx pptx 等）';

  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.style.display = 'none';
  input.id = 'attach-input';
  input.accept = '.png,.jpg,.jpeg,.gif,.webp,.bmp,.pdf,.txt,.md,.csv,.json,.log,'
    + '.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip';

  btn.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = '';
    for (const f of files) {
      btn.disabled = true;
      btn.textContent = `上传中 ${f.name.slice(0, 12)}…`;
      try {
        const att = await uploadFile(f);
        pending.push({ id: att.id, name: att.name, size: att.size });
        renderBar();
      } catch (e) {
        bar.style.display = 'flex';
        const warn = document.createElement('span');
        warn.style.cssText = 'color:#b91c1c;font-size:12px';
        warn.textContent = e.message || '上传失败';
        bar.append(warn);
        setTimeout(() => warn.remove(), 6000);
      } finally {
        btn.disabled = false;
        btn.textContent = '📎 附件';
      }
    }
  });

  form.append(btn, input);
  // 让按钮和输入框排一起
}

const t = setInterval(() => {
  if ($('#app') && !$('#app').classList.contains('hidden')) {
    clearInterval(t);
    initAttachUi();
  }
}, 800);


// 供截图模块等外部模块复用待发送附件列表
window.__panelAttach = {
  add(a) {
    pending.push({ id: a.id, name: a.name, size: a.size || 0 });
    renderBar();
  },
  list() { return pending.slice(); },
  ws() { return wsId; },
  render() { renderBar(); },
};
