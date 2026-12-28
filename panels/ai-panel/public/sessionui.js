// sessionui.js —— 任务管理增强：归档 / 置顶 / 复制 / 导出 / 搜索
const SX = { meta: {}, showArchived: false, query: '', hits: null, applying: false, searchTimer: null };

const sxFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = ((init && init.method) || 'GET').toUpperCase();
  const res = await sxFetch(input, init);
  try {
    if (method === 'GET' && /\/api\/sessions(\?|$)/.test(url)) {
      const j = await res.clone().json();
      if (j && Array.isArray(j.sessions)) {
        const next = {};
        for (const row of j.sessions) {
          next[row.id] = {
            archived: Number(row.archived) === 1,
            pinned: Number(row.pinned) === 1,
            count: Number(row.message_count) || 0,
          };
        }
        SX.meta = next;
        if (SX.query) runSearch();
        setTimeout(applyList, 0);
      }
    } else if (method === 'GET' && /\/api\/sessions\/[^/?]+$/.test(url)) {
      const j = await res.clone().json();
      const row = j && j.session;
      if (row && row.id) {
        SX.meta[row.id] = {
          archived: Number(row.archived) === 1,
          pinned: Number(row.pinned) === 1,
          count: (j.messages || []).length,
        };
      }
    }
  } catch { /* 忽略解析失败 */ }
  return res;
};

function sxToast(text, isErr) {
  const n = document.createElement('div');
  n.textContent = text;
  n.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10003;padding:8px 14px;'
    + 'border-radius:8px;background:' + (isErr ? '#7f1d1d' : '#111827') + ';color:#fff;font-size:13px;opacity:.94';
  document.body.append(n);
  setTimeout(() => n.remove(), 2800);
}

async function sxPatch(id, body) {
  const res = await sxFetch('/api/sessions/' + encodeURIComponent(id), {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('操作失败 HTTP ' + res.status));
  return data.session;
}

async function sxReload() {
  if (window.__panelReloadSessions) {
    await window.__panelReloadSessions();
  } else {
    await sxFetch('/api/sessions', { credentials: 'same-origin' });
  }
  applyList();
}

async function sxDo(id, action) {
  const cur = SX.meta[id] || {};
  if (action === 'pin') {
    await sxPatch(id, { pinned: !cur.pinned });
    sxToast(cur.pinned ? '已取消置顶' : '已置顶');
  } else if (action === 'archive') {
    await sxPatch(id, { archived: !cur.archived });
    sxToast(cur.archived ? '已从归档恢复' : '已归档，可在「已归档」里找回');
  } else if (action === 'duplicate') {
    const res = await sxFetch('/api/sessions/' + encodeURIComponent(id) + '/duplicate', {
      method: 'POST', credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '复制失败');
    sxToast('已复制为新任务');
  } else if (action === 'exportMd' || action === 'exportJson') {
    const fmt = action === 'exportMd' ? 'md' : 'json';
    const link = document.createElement('a');
    link.href = '/api/sessions/' + encodeURIComponent(id) + '/export?format=' + fmt;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
    sxToast('已开始下载导出文件');
    return;
  } else if (action === 'rename') {
    const item = document.querySelector('#session-list .session-item[data-id="' + id + '"]');
    const title = item && item.querySelector('.session-title');
    if (title) title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return;
  }
  await sxReload();
}

async function runSearch() {
  const q = SX.query.trim();
  if (!q) { SX.hits = null; applyList(); return; }
  try {
    const res = await sxFetch('/api/sessions/search?q=' + encodeURIComponent(q), { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    const ids = new Set((data.sessions || []).map((row) => row.id));
    const hitMap = {};
    for (const row of (data.sessions || [])) hitMap[row.id] = Number(row.hit_count) || 0;
    SX.hits = { ids, hitMap };
  } catch {
    SX.hits = { ids: new Set(), hitMap: {} };
  }
  applyList();
}

function sxMenuFor(id) {
  const existing = document.getElementById('sx-menu');
  if (existing) existing.remove();
  const cur = SX.meta[id] || {};
  const menu = document.createElement('div');
  menu.id = 'sx-menu';
  menu.className = 'sx-menu';
  const items = [
    [cur.pinned ? '取消置顶' : '置顶', 'pin'],
    [cur.archived ? '恢复（取消归档）' : '归档', 'archive'],
    ['复制对话', 'duplicate'],
    ['重命名', 'rename'],
    ['导出 Markdown', 'exportMd'],
    ['导出 JSON', 'exportJson'],
  ];
  for (const [label, action] of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sx-menu-item';
    b.textContent = label;
    b.addEventListener('click', async () => {
      menu.remove();
      try { await sxDo(id, action); } catch (err) { sxToast(err.message || '操作失败', true); }
    });
    menu.append(b);
  }
  document.body.append(menu);
  return menu;
}

function sxOpenMenu(event, id) {
  event.stopPropagation();
  const menu = sxMenuFor(id);
  const rect = event.currentTarget.getBoundingClientRect();
  const w = 168;
  menu.style.visibility = 'hidden';
  requestAnimationFrame(() => {
    menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - w - 8)) + 'px';
    menu.style.top = Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px';
    menu.style.visibility = 'visible';
  });
  setTimeout(() => {
    document.addEventListener('click', () => menu.remove(), { once: true });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menu.remove(); }, { once: true });
  }, 0);
}

function applyList() {
  const list = document.getElementById('session-list');
  if (!list || SX.applying) return;
  SX.applying = true;
  try {
    const items = [...list.querySelectorAll('.session-item')];
    for (const item of items) {
      const id = item.dataset.id;
      const meta = SX.meta[id] || {};
      let hide = false;
      if (SX.hits) hide = !SX.hits.ids.has(id);
      else if (meta.archived && !SX.showArchived) hide = true;
      item.hidden = hide;
      item.classList.toggle('sx-archived', Boolean(meta.archived));
      item.classList.toggle('sx-pinned', Boolean(meta.pinned));

      if (meta.pinned && !item.querySelector('.sx-flag')) {
        const flag = document.createElement('span');
        flag.className = 'sx-flag';
        flag.textContent = '📌';
        item.insertBefore(flag, item.firstChild);
      } else if (!meta.pinned) {
        const flag = item.querySelector('.sx-flag');
        if (flag) flag.remove();
      }

      if (SX.hits && SX.hits.hitMap[id] > 0 && !item.querySelector('.sx-hit')) {
        const hit = document.createElement('span');
        hit.className = 'sx-hit';
        hit.textContent = SX.hits.hitMap[id] + ' 条命中';
        item.insertBefore(hit, item.querySelector('.session-delete'));
      } else if (!(SX.hits && SX.hits.hitMap[id] > 0)) {
        const hit = item.querySelector('.sx-hit');
        if (hit) hit.remove();
      }

      if (!item.querySelector('.sx-more')) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'link-btn sx-more';
        more.textContent = '⋯';
        more.title = '更多操作：置顶 / 归档 / 复制 / 导出';
        more.addEventListener('click', (event) => sxOpenMenu(event, id));
        const del = item.querySelector('.session-delete');
        item.insertBefore(more, del || null);
      }
    }
    updateArchivedToggle();
  } finally {
    SX.applying = false;
  }
}

function updateArchivedToggle() {
  const btn = document.getElementById('sx-archived-toggle');
  if (!btn) return;
  const total = Object.values(SX.meta).filter((m) => m.archived).length;
  btn.textContent = (SX.showArchived ? '▾ ' : '▸ ') + '已归档 ' + total;
  btn.classList.toggle('active', SX.showArchived);
}

function sxBuildToolbar() {
  const head = document.querySelector('.session-head');
  const list = document.getElementById('session-list');
  if (!head || !list || document.getElementById('sx-tools')) return;

  const tools = document.createElement('div');
  tools.id = 'sx-tools';

  const search = document.createElement('input');
  search.id = 'sx-search';
  search.type = 'search';
  search.placeholder = '搜索任务标题或对话内容…';
  search.addEventListener('input', () => {
    SX.query = search.value;
    if (SX.searchTimer) clearTimeout(SX.searchTimer);
    SX.searchTimer = setTimeout(runSearch, 320);
  });

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'sx-archived-toggle';
  toggle.className = 'sx-toggle';
  toggle.textContent = '▸ 已归档 0';
  toggle.addEventListener('click', () => {
    SX.showArchived = !SX.showArchived;
    if (SX.showArchived) { SX.query = ''; search.value = ''; SX.hits = null; }
    applyList();
  });

  tools.append(search, toggle);
  head.parentNode.insertBefore(tools, list);
  updateArchivedToggle();
}

const sxTimer = setInterval(() => {
  const app = document.getElementById('app');
  if (app && !app.classList.contains('hidden') && document.getElementById('session-list')) {
    clearInterval(sxTimer);
    sxBuildToolbar();
    applyList();
    new MutationObserver(() => { if (!SX.applying) applyList(); })
      .observe(document.getElementById('session-list'), { childList: true, subtree: false });
    sxFetch('/api/sessions', { credentials: 'same-origin' }).catch(() => {});
  }
}, 800);
