// composer.js v5 —— 草稿保存 + 自动增高（含程序赋值）+ 刷新后回到上次会话
const DRAFT_KEY = 'panel.draft.';
const LAST_KEY = 'panel.lastSession';
const MIN_H = 76;
const MAX_H = 320;
const LAST_AT_BOOT = (() => {
  try { return localStorage.getItem(LAST_KEY) || ''; } catch { return ''; }
})();

let curSession = null;
let rememberEnabled = false;   // 在校正完成前不写 LAST_KEY，否则会被 sessions[0] 覆盖

const inputEl = () => document.getElementById('message-input');

function store(key, value) { try { localStorage.setItem(key, value); } catch { /* 存储不可用 */ } }
function load(key) { try { return localStorage.getItem(key) || ''; } catch { return ''; } }
function drop(key) { try { localStorage.removeItem(key); } catch { /* 存储不可用 */ } }

// 当前会话 id：内存优先，其次看侧栏里 active 的那条（兜底，避免拿不到 id 就不存草稿）
function activeId() {
  if (curSession) return curSession;
  const item = document.querySelector('#session-list .session-item.active');
  return item ? item.dataset.id : null;
}

function autosize() {
  const el = inputEl();
  if (!el) return;
  el.style.height = 'auto';
  const need = el.scrollHeight + 2;
  el.style.height = Math.max(MIN_H, Math.min(need, MAX_H)) + 'px';
  el.style.overflowY = need > MAX_H ? 'auto' : 'hidden';
}

// app.js 清空输入框用的是 el.value = ''（属性赋值，不触发 input 事件），
// 所以必须拦 setter，否则发送后高度停在长文本时撑开的值上。
function hookValue(el) {
  if (!el || el.__autosizeHooked) return;
  const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  if (!proto || !proto.get || !proto.set) return;
  Object.defineProperty(el, 'value', {
    configurable: true,
    get() { return proto.get.call(this); },
    set(v) {
      proto.set.call(this, v);
      autosize();
    },
  });
  el.__autosizeHooked = true;
}

function saveDraft() {
  const el = inputEl();
  const id = activeId();
  if (!el || !id) return;
  if (el.value) store(DRAFT_KEY + id, el.value);
  else drop(DRAFT_KEY + id);
}

function restoreDraft() {
  const el = inputEl();
  const id = activeId();
  if (!el || !id) return;
  if (el.value && el.value.trim()) return; // 用户已在输入，不覆盖
  const saved = load(DRAFT_KEY + id);
  if (saved) el.value = saved;
  autosize();
}

function switchSession(id) {
  if (!id || id === curSession) return;
  const prev = curSession;
  if (prev) {
    const el = inputEl();
    if (el && el.value) store(DRAFT_KEY + prev, el.value); // 旧会话的草稿先存回去
  }
  curSession = id;
  if (rememberEnabled) store(LAST_KEY, id); // 校正完成前不写，防止被 loadInitial 选中的 sessions[0] 覆盖
  const el = inputEl();
  if (el) el.value = '';
  autosize();
  setTimeout(restoreDraft, 50);
  setTimeout(restoreDraft, 400); // app.js 后续可能重置输入框，再补一次
}

// 跟踪会话切换；发送成功后作废草稿，发送失败把文字还回输入框
const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = ((init && init.method) || 'GET').toUpperCase();
  const sendMatch = /\/api\/sessions\/([^/]+)\/messages$/.exec(url);

  let sentText = '';
  if (method === 'POST' && sendMatch && init && typeof init.body === 'string') {
    try { sentText = JSON.parse(init.body).content || ''; } catch { sentText = ''; }
  }

  const res = await origFetch(input, init);

  if (method === 'POST' && sendMatch) {
    const sid = decodeURIComponent(sendMatch[1]);
    if (res.ok) {
      drop(DRAFT_KEY + sid);
    } else if (sentText) {
      // 发送失败：app.js 已经把输入框清空了，补回去省得重打
      const el = inputEl();
      if (el && !el.value.trim()) { el.value = sentText; saveDraft(); }
    }
  }

  if (method === 'GET' && /\/api\/sessions\/[^/?]+$/.test(url)) {
    try {
      const json = await res.clone().json();
      const s = json && json.session;
      if (s && s.id) switchSession(s.id);
    } catch { /* ignore */ }
  }
  return res;
};

document.addEventListener('input', (event) => {
  const t = event.target;
  if (t && t.id === 'message-input') { autosize(); saveDraft(); } // 立即存，不做防抖
}, true);

// 表单提交（点击发送 / 回车）后立刻重算高度，不等 fetch 回来
document.addEventListener('submit', (event) => {
  if (event.target && event.target.id === 'composer') setTimeout(autosize, 0);
}, true);

window.addEventListener('beforeunload', saveDraft);
window.addEventListener('resize', autosize);

// ---- 刷新后回到上次停留的会话 ----
// loadInitial() 无条件选中 sessions[0]，且是异步的；这里在启动窗口内持续校正，
// 直到 active 条目确实是上次那个，或用户自己点了会话列表。
const bootAt = Date.now();
const BOOT_WINDOW = 15000;
let enforced = false;
let userTouched = false;
let clicks = 0;

document.addEventListener('click', (e) => {
  const el = e.target;
  const item = el && el.closest ? el.closest('#session-list .session-item') : null;
  if (item && e.isTrusted) {
    userTouched = true;
    enforced = true;
    rememberEnabled = true;
  }
}, true);

function enforceLastSession() {
  if (enforced || userTouched) return;
  if (Date.now() - bootAt > BOOT_WINDOW) { enforceDone(); return; }
  const list = document.getElementById('session-list');
  if (!list) return;
  if (!LAST_AT_BOOT) { enforced = true; rememberEnabled = true; return; }
  const active = list.querySelector('.session-item.active');
  if (active && active.dataset.id === LAST_AT_BOOT) { enforceDone(); return; }
  if (clicks >= 5) { enforceDone(); return; }
  for (const item of list.querySelectorAll('.session-item')) {
    if (item.dataset.id === LAST_AT_BOOT) { clicks += 1; item.click(); return; }
  }
}

function enforceDone() {
  enforced = true;
  rememberEnabled = true;
}

const bootTimer = setInterval(() => {
  const app = document.getElementById('app');
  const el = inputEl();
  if (!app || app.classList.contains('hidden') || !el) return;
  clearInterval(bootTimer);
  hookValue(el);
  autosize();
  enforceLastSession();
  const list = document.getElementById('session-list');
  if (list) new MutationObserver(enforceLastSession).observe(list, { childList: true });
  const tick = setInterval(() => {
    enforceLastSession();
    if (enforced || userTouched || Date.now() - bootAt > BOOT_WINDOW) clearInterval(tick);
  }, 400);
}, 800);
