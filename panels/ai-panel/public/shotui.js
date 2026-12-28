// shotui.js v3 —— 截图：https 用系统级截屏，http 用「当前页面截图」(SVG foreignObject)，两种都支持 Ctrl+V 粘贴
const $s = (s, r = document) => r.querySelector(s);

function shotToast(text, isErr) {
  const n = document.createElement('div');
  n.textContent = text;
  n.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10001;padding:8px 14px;'
    + 'border-radius:8px;background:' + (isErr ? '#7f1d1d' : '#111827') + ';color:#fff;font-size:13px;opacity:.94';
  document.body.append(n);
  setTimeout(() => n.remove(), 4200);
}

function shotName(ext) {
  const d = new Date();
  const p = (v) => String(v).padStart(2, '0');
  return 'screenshot-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
    + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + (ext || '.png');
}

// 浏览器只在安全上下文（https / localhost / 被白名单的源）暴露 getDisplayMedia
function canScreenCapture() {
  return !!(window.isSecureContext
    && navigator.mediaDevices
    && typeof navigator.mediaDevices.getDisplayMedia === 'function');
}

async function shotUpload(blob, name) {
  const ws = (window.__panelAttach && window.__panelAttach.ws && window.__panelAttach.ws()) || 'trae';
  const r = await fetch('/api/uploads?workspace=' + encodeURIComponent(ws), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': blob.type || 'image/png', 'X-File-Name': encodeURIComponent(name) },
    body: blob,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('上传失败（HTTP ' + r.status + '）'));
  return data.attachment;
}

function addPending(att, name) {
  if (window.__panelAttach && window.__panelAttach.add) {
    window.__panelAttach.add({ id: att.id, name: att.name || name, size: att.size || 0 });
    return true;
  }
  return false;
}

// ---------- 收集样式表（SVG 内的 HTML 不会加载外部 CSS，必须内联） ----------
async function collectCss() {
  const parts = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) parts.push(rule.cssText);
      continue;
    } catch { /* 跨域样式表读不到规则，退回 fetch 原文 */ }
    if (sheet.href) {
      try {
        const text = await fetch(sheet.href, { credentials: 'same-origin' }).then((r) => r.text());
        parts.push(text);
      } catch { /* 该表放弃 */ }
    }
  }
  return parts.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

// 把实时表单值写进克隆（outerHTML 不含 value/checked）
function syncFormValues(cloneRoot) {
  const live = Array.from(document.querySelectorAll('input, textarea, select'));
  const copy = Array.from(cloneRoot.querySelectorAll('input, textarea, select'));
  for (let i = 0; i < live.length && i < copy.length; i += 1) {
    const a = live[i];
    const b = copy[i];
    if (a.tagName === 'TEXTAREA') {
      b.textContent = a.value;
    } else if (a.tagName === 'SELECT') {
      const opts = Array.from(b.querySelectorAll('option'));
      opts.forEach((o, idx) => {
        if (a.options[idx] && a.options[idx].selected) o.setAttribute('selected', 'selected');
        else o.removeAttribute('selected');
      });
    } else if (a.type === 'checkbox' || a.type === 'radio') {
      if (a.checked) b.setAttribute('checked', 'checked');
      else b.removeAttribute('checked');
    } else {
      b.setAttribute('value', a.value);
    }
  }
}

// ---------- HTTP 下可用的页面截图 ----------
async function pageSnapshot() {
  const root = document.documentElement;
  const w = Math.min(3000, Math.max(root.scrollWidth, window.innerWidth));
  const h = Math.min(4000, Math.max(root.scrollHeight, window.innerHeight));
  const css = await collectCss();

  const clone = document.body.cloneNode(true);
  clone.querySelectorAll('script').forEach((n) => n.remove());
  syncFormValues(clone);

  const bg = getComputedStyle(document.body).backgroundColor || '#0b1019';
  const bodyHtml = new XMLSerializer().serializeToString(clone);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">'
    + '<foreignObject x="0" y="0" width="' + w + '" height="' + h + '">'
    + '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + w + 'px;height:' + h + 'px;'
    + 'overflow:hidden;background:' + bg + '">'
    + '<style>' + css + '</style>'
    + bodyHtml
    + '</div></foreignObject></svg>';

  const img = new Image();
  img.decoding = 'sync';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('页面渲染失败'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });

  const scale = Math.min(1, Math.sqrt(6000000 / (w * h)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('截图导出失败');
  return blob;
}

// ---------- https 下的系统级截屏（Windows 窗口 / 标签页） ----------
async function shotTakeScreen() {
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2 }, audio: false });
  } catch (e) {
    if (e && e.name === 'NotAllowedError') shotToast('已取消截图');
    return;
  }
  const video = document.createElement('video');
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  try {
    await video.play();
    await new Promise((r) => setTimeout(r, 350));
    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0, w, h);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('截图失败');
    const name = shotName('.png');
    const att = await shotUpload(blob, name);
    addPending(att, name);
    shotToast('已添加截图 ' + (att.name || name));
  } catch (e) {
    shotToast(e.message || '截图失败', true);
  } finally {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
}

// ---------- 兜底说明浮层 ----------
function shotHelp() {
  const old = document.getElementById('shot-help');
  if (old) { old.remove(); return; }
  const back = document.createElement('div');
  back.id = 'shot-help';
  back.className = 'shot-help-backdrop';
  const card = document.createElement('div');
  card.className = 'shot-help-card';
  const title = document.createElement('div');
  title.className = 'shot-help-title';
  title.textContent = '截图用不了？试试这两种办法';
  const body = document.createElement('div');
  body.className = 'shot-help-body';
  body.innerHTML =
    '<p>当前地址 <code>' + location.protocol + '//' + location.host + '</code> 不是 https，'
    + '浏览器禁止网页抓取系统屏幕（这是浏览器限制，页面改不了）。</p>'
    + '<p><b>办法一：点「📷 截图页面」</b><br>直接把当前面板页面截成图片发出去。</p>'
    + '<p><b>办法二：系统截图 + Ctrl+V</b><br>'
    + 'Windows <code>Win+Shift+S</code>，macOS <code>Ctrl+Cmd+Shift+4</code>，手机用系统截屏，'
    + '然后点一下输入框按 <code>Ctrl+V</code>（macOS <code>Cmd+V</code>）。</p>'
    + '<p><b>办法三：改用 https 地址</b><br>https 下「📷 截图」可以抓系统屏幕或整个标签页。</p>';
  const actions = document.createElement('div');
  actions.className = 'shot-help-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn small primary';
  close.textContent = '知道了';
  close.addEventListener('click', () => back.remove());
  actions.append(close);
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  card.append(title, body, actions);
  back.append(card);
  document.body.append(back);
}

// ---------- 粘贴图片（Ctrl+V）：任何访问方式都能用 ----------
document.addEventListener('paste', async (e) => {
  const cd = e.clipboardData;
  if (!cd) return;
  const files = [];
  for (const it of Array.from(cd.items || [])) {
    if (it.kind === 'file' && /^image\//.test(it.type || '')) {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  if (!files.length) return;
  e.preventDefault();
  for (const f of files) {
    const ext = f.type === 'image/jpeg' ? '.jpg' : f.type === 'image/webp' ? '.webp' : '.png';
    const name = shotName(ext);
    try {
      const att = await shotUpload(f, name);
      if (addPending(att, name)) shotToast('已粘贴截图 ' + (att.name || name));
      else shotToast('上传成功，但找不到附件区，请刷新页面', true);
    } catch (err) {
      shotToast(err.message || '粘贴上传失败', true);
    }
  }
});

function initShotButton() {
  const form = $s('#composer');
  if (!form || $s('#shot-btn')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'shot-btn';
  btn.className = 'btn small';
  const screenOk = canScreenCapture();
  btn.textContent = screenOk ? '📷 截图' : '📷 截图页面';
  btn.title = screenOk
    ? '截取屏幕或标签页，作为附件发送到当前会话'
    : '把当前面板页面截成图片作为附件（也支持 Ctrl+V 粘贴系统截图）';

  btn.addEventListener('click', async () => {
    const old = btn.textContent;
    btn.disabled = true;
    try {
      if (canScreenCapture()) {
        btn.textContent = '截图中…';
        await shotTakeScreen();
      } else {
        btn.textContent = '生成中…';
        const blob = await pageSnapshot();
        const name = shotName('.png');
        const att = await shotUpload(blob, name);
        if (addPending(att, name)) {
          shotToast('已添加页面截图 ' + (att.name || name) + '（截别的窗口请 Ctrl+V 粘贴）');
        } else {
          shotToast('上传成功，但找不到附件区，请刷新页面', true);
        }
      }
    } catch (e) {
      shotToast(e.message || '截图失败', true);
      shotHelp();
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
  form.append(btn);
}

const shotTimer = setInterval(() => {
  const app = $s('#app');
  if (app && !app.classList.contains('hidden')) {
    clearInterval(shotTimer);
    initShotButton();
  }
}, 800);
