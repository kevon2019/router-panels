// interject.js —— 生成过程中插话：排队，本轮结束后自动发送
const ijQueue = [];
let ijBar = null;
let ijWatching = false;

const ijInput = () => document.getElementById('message-input');
const ijSendBtn = () => document.getElementById('send-btn');

function ijStreaming() {
  const b = ijSendBtn();
  return !!b && (b.textContent || '').trim() === '停止';
}

function ijToast(text, isErr) {
  const n = document.createElement('div');
  n.textContent = text;
  n.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10001;padding:8px 14px;'
    + 'border-radius:8px;background:' + (isErr ? '#7f1d1d' : '#111827') + ';color:#fff;font-size:13px;opacity:.94';
  document.body.append(n);
  setTimeout(() => n.remove(), 3000);
}

function ijRender() {
  if (!ijBar) return;
  ijBar.replaceChildren();
  const streaming = ijStreaming();
  if (!streaming && ijQueue.length === 0) { ijBar.style.display = 'none'; return; }
  ijBar.style.display = 'flex';

  if (streaming) {
    const hint = document.createElement('span');
    hint.className = 'ij-hint';
    hint.textContent = '⏳ 正在生成 · 输入后按 Enter 可插话';
    ijBar.append(hint);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'interject-btn';
    btn.className = 'btn small';
    btn.textContent = '⏳ 插话';
    btn.title = '把输入框内容排进队列，本轮生成结束后自动发送';
    btn.addEventListener('click', () => ijEnqueue());
    ijBar.append(btn);
  }

  ijQueue.forEach((text, index) => {
    const chip = document.createElement('span');
    chip.className = 'ij-chip';
    const label = document.createElement('span');
    label.textContent = (index + 1) + '. ' + (text.length > 26 ? text.slice(0, 26) + '…' : text);
    label.title = text;
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.title = '取消这条插话';
    x.addEventListener('click', () => { ijQueue.splice(index, 1); ijRender(); });
    chip.append(label, x);
    ijBar.append(chip);
  });
}

function ijEnqueue() {
  const el = ijInput();
  if (!el) return;
  const text = (el.value || '').trim();
  if (!text) { ijToast('先在输入框写要插话的内容', true); return; }
  ijQueue.push(text);
  el.value = '';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  ijRender();
  ijToast('已排入插话队列（第 ' + ijQueue.length + ' 条）');
}

// 生成结束后把队列里的内容依次发出去
function ijFlush() {
  if (ijQueue.length === 0 || ijStreaming()) return;
  const el = ijInput();
  if (!el) return;
  const next = ijQueue.shift();
  const cur = (el.value || '').trim();
  if (cur) ijQueue.push(cur); // 用户又在打字：先把它排到队尾，避免丢
  el.value = next;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  ijRender();
  const form = document.getElementById('composer');
  if (form && !ijStreaming()) form.requestSubmit();
}

function ijWatch() {
  if (ijWatching) return;
  const btn = ijSendBtn();
  if (!btn) return;
  ijWatching = true;
  new MutationObserver(() => {
    const streaming = ijStreaming();
    ijRender();
    if (!streaming && ijQueue.length > 0) setTimeout(ijFlush, 1000);
  }).observe(btn, { childList: true, characterData: true, subtree: true });
}

function ijInit() {
  const form = document.getElementById('composer');
  if (!form || ijBar) return;
  ijBar = document.createElement('div');
  ijBar.id = 'interject-bar';
  ijBar.style.display = 'none';
  form.parentNode.insertBefore(ijBar, form);
  ijRender();
  ijWatch();
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  const t = e.target;
  if (!t || t.id !== 'message-input') return;
  if (!ijStreaming()) return;
  e.preventDefault();
  e.stopPropagation();
  ijEnqueue();
}, true);

const ijTimer = setInterval(() => {
  const app = document.getElementById('app');
  if (app && !app.classList.contains('hidden') && document.getElementById('send-btn')) {
    clearInterval(ijTimer);
    ijInit();
  }
}, 800);
