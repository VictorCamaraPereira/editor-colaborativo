'use strict';
/* CoTexto — front. Sem framework: DOM na mão.
 *
 * Como a edição funciona aqui:
 * 1. Você digita no textarea. A gente compara o texto velho com o novo
 *    (diff por prefixo/sufixo) e descobre o que entrou e o que saiu.
 * 2. Isso vira operação CRDT: nós novos (insert) e IDs marcados (delete),
 *    aplicados localmente na hora e mandados pelo WebSocket.
 * 3. Quando chega operação de outra pessoa, aplicamos no nosso estado
 *    CRDT e redesenhamos o textarea tentando manter seu cursor no lugar.
 * Como o CRDT converge, os dois lados terminam com o mesmo texto mesmo
 * digitando ao mesmo tempo no mesmo ponto.
 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let token = localStorage.getItem('cotexto-token') || null;
let me = null;
let docs = [];
let currentDocId = null;
let role = null;
let ws = null;
let state = null;          // estado CRDT do documento aberto
let site = null;           // identidade desta aba no CRDT (usuário + aleatório)
let rev = 0;
let comments = [];
let presenceUsers = [];
let lastText = '';         // último texto conhecido do textarea
let applyingRemote = false;
let selectedHistoryRev = null;

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('erro ' + res.status));
  return data;
}

// ------------------------------------------------------------------ login
let authMode = 'login';
$('auth-toggle').addEventListener('click', () => {
  authMode = authMode === 'login' ? 'register' : 'login';
  $('auth-name-wrap').hidden = authMode === 'login';
  $('auth-submit').textContent = authMode === 'login' ? 'Entrar' : 'Criar conta';
  $('auth-toggle').textContent = authMode === 'login'
    ? 'Ainda não tenho conta — cadastrar' : 'Já tenho conta — entrar';
});

async function doLogin(username, password) {
  const data = await api('/api/login', { method: 'POST', body: JSON.stringify({ username, password }) });
  token = data.token;
  me = data.user;
  localStorage.setItem('cotexto-token', token);
  enterApp();
}

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('auth-error').hidden = true;
  const username = $('auth-username').value.trim();
  const password = $('auth-password').value;
  try {
    if (authMode === 'register') {
      await api('/api/register', {
        method: 'POST',
        body: JSON.stringify({ username, password, name: $('auth-name').value.trim() }),
      });
    }
    await doLogin(username, password);
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').hidden = false;
  }
});

document.querySelectorAll('[data-demo]').forEach((btn) => {
  btn.addEventListener('click', () => {
    doLogin(btn.dataset.demo, '123456').catch((err) => {
      $('auth-error').textContent = err.message;
      $('auth-error').hidden = false;
    });
  });
});

$('logout').addEventListener('click', () => {
  localStorage.removeItem('cotexto-token');
  location.reload();
});

// ------------------------------------------------------------------ app
async function enterApp() {
  $('auth-screen').hidden = true;
  $('app-screen').hidden = false;
  $('me-name').textContent = me.name;
  $('me-username').textContent = '@' + me.username;
  const av = $('me-avatar');
  av.textContent = me.name.slice(0, 1).toUpperCase();
  av.style.background = me.color;
  await loadDocs();
  if (docs.length) openDoc(docs[0].id);
}

async function loadDocs() {
  const data = await api('/api/docs');
  docs = data.docs;
  renderDocList();
}

function renderDocList() {
  const list = $('doc-list');
  list.innerHTML = docs.map((d) => `
    <button type="button" class="doc-item ${d.id === currentDocId ? 'active' : ''}" data-doc="${d.id}">
      <strong>${esc(d.title)}</strong>
      <small>${d.role} · rev ${d.rev} · ${new Date(d.updatedAt).toLocaleDateString('pt-BR')}</small>
    </button>`).join('') || '<p style="color:var(--ink-soft)">Nenhum documento ainda.</p>';
  list.querySelectorAll('[data-doc]').forEach((el) =>
    el.addEventListener('click', () => openDoc(el.dataset.doc)));
}

$('new-doc').addEventListener('click', async () => {
  const title = prompt('Título do novo documento:', 'Sem título');
  if (title === null) return;
  const { doc } = await api('/api/docs', { method: 'POST', body: JSON.stringify({ title }) });
  await loadDocs();
  openDoc(doc.id);
});

// ------------------------------------------------------------------ editor
function openDoc(docId) {
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  currentDocId = docId;
  renderDocList();
  $('empty-state').hidden = true;
  $('editor-wrap').hidden = false;
  setConn(false);
  site = me.username + '-' + Math.random().toString(36).slice(2, 8);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(token)}&doc=${encodeURIComponent(docId)}`);

  ws.onopen = () => setConn(true);
  ws.onclose = () => { setConn(false); };
  ws.onerror = () => setConn(false);
  ws.onmessage = (event) => handleWsMessage(JSON.parse(event.data));
}

function setConn(on) {
  const el = $('conn-status');
  el.className = 'conn ' + (on ? 'on' : 'off');
  el.title = on ? 'conectado em tempo real' : 'desconectado';
}

function handleWsMessage(msg) {
  if (msg.type === 'init') {
    role = msg.role;
    rev = msg.rev;
    state = CRDT.deserialize(msg.nodes);
    comments = msg.comments || [];
    $('doc-title').value = msg.doc.title;
    applyRole();
    setEditorText(CRDT.text(state), null);
    renderComments();
    updateStats();
    loadDocs();
  } else if (msg.type === 'op') {
    // Operação de outra pessoa: aplica no CRDT e redesenha mantendo o cursor.
    const editor = $('editor');
    const cursor = editor.selectionStart;
    const before = CRDT.text(state);
    for (const node of msg.inserts || []) CRDT.applyInsert(state, node);
    for (const id of msg.deletes || []) CRDT.applyDelete(state, id);
    rev = msg.rev;
    const after = CRDT.text(state);
    // Ajusta o cursor pelo diff: se a mudança foi antes dele, empurra junto.
    const d = CRDT.diffText(before, after);
    let newCursor = cursor;
    const cursorCp = Array.from(before.slice(0, cursor)).length;
    if (d.start < cursorCp) {
      const delta = Array.from(d.inserted).length - d.removed;
      newCursor = Array.from(after).slice(0, Math.max(d.start, cursorCp + delta)).join('').length;
    }
    setEditorText(after, newCursor);
    updateStats();
  } else if (msg.type === 'ack') {
    rev = msg.rev;
    updateStats();
  } else if (msg.type === 'presence') {
    presenceUsers = msg.users;
    renderPresence();
    renderBackdrop();
  } else if (msg.type === 'comment') {
    comments.push(msg.comment);
    renderComments();
    if (msg.comment.author !== me.username) toast(msg.comment.name + ' comentou no documento');
  } else if (msg.type === 'comment-resolved') {
    const c = comments.find((x) => x.id === msg.id);
    if (c) c.resolved = msg.resolved;
    renderComments();
  } else if (msg.type === 'title') {
    $('doc-title').value = msg.title;
    loadDocs();
  } else if (msg.type === 'shares') {
    loadDocs();
  } else if (msg.type === 'reset') {
    state = CRDT.deserialize(msg.nodes);
    rev = msg.rev;
    setEditorText(CRDT.text(state), null);
    updateStats();
    toast('Documento restaurado para uma versão anterior');
  } else if (msg.type === 'doc-deleted') {
    toast('Este documento foi apagado pelo dono');
    currentDocId = null;
    $('editor-wrap').hidden = true;
    $('empty-state').hidden = false;
    loadDocs();
  } else if (msg.type === 'error') {
    toast(msg.error);
  }
}

function applyRole() {
  const badge = $('role-badge');
  badge.textContent = role;
  badge.className = 'badge ' + role;
  const readonly = role === 'leitor';
  $('editor').readOnly = readonly;
  $('doc-title').readOnly = readonly;
  $('readonly-note').hidden = !readonly;
  $('btn-share').hidden = role !== 'dono';
}

function setEditorText(text, cursor) {
  const editor = $('editor');
  applyingRemote = true;
  editor.value = text;
  lastText = text;
  if (cursor !== null && document.activeElement === editor) {
    editor.setSelectionRange(cursor, cursor);
  }
  applyingRemote = false;
  renderBackdrop();
}

function updateStats() {
  const text = state ? CRDT.text(state) : '';
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  $('stat-rev').textContent = 'revisão ' + rev;
  $('stat-words').textContent = words + (words === 1 ? ' palavra' : ' palavras') +
    ' · ' + Array.from(text).length + ' caracteres';
}

// Digitação local -> operação CRDT -> WebSocket.
$('editor').addEventListener('input', () => {
  if (applyingRemote || !state || role === 'leitor') return;
  const newText = $('editor').value;
  const d = CRDT.diffText(lastText, newText);
  if (!d.removed && !d.inserted) return;
  const deletes = d.removed ? CRDT.idsInRange(state, d.start, d.start + d.removed) : [];
  const inserts = d.inserted ? CRDT.makeInserts(state, site, d.start, d.inserted) : [];
  for (const id of deletes) CRDT.applyDelete(state, id);
  for (const node of inserts) CRDT.applyInsert(state, node);
  lastText = CRDT.text(state);
  // Se o CRDT ordenou diferente do que foi digitado (concorrência no mesmo
  // ponto), sincroniza o textarea com a verdade convergida.
  if ($('editor').value !== lastText) {
    const cursor = $('editor').selectionStart;
    setEditorText(lastText, Math.min(cursor, lastText.length));
  } else {
    renderBackdrop();
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'op', inserts, deletes }));
  }
  updateStats();
  sendPresence();
});

// ------------------------------------------------------------------ presença
let presenceTimer = null;
function sendPresence() {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const editor = $('editor');
    const toCp = (idx) => Array.from(editor.value.slice(0, idx)).length;
    ws.send(JSON.stringify({
      type: 'presence',
      cursor: toCp(editor.selectionStart),
      selEnd: toCp(editor.selectionEnd),
    }));
    const before = editor.value.slice(0, editor.selectionStart);
    const line = before.split('\n').length;
    const col = before.length - before.lastIndexOf('\n');
    $('stat-cursor').textContent = 'linha ' + line + ', coluna ' + col;
  }, 60);
}
['keyup', 'click', 'select', 'focus'].forEach((ev) => $('editor').addEventListener(ev, sendPresence));
$('editor').addEventListener('scroll', () => {
  const bd = $('backdrop-text');
  bd.style.transform = `translate(${-$('editor').scrollLeft}px, ${-$('editor').scrollTop}px)`;
  updateCommentQuote();
});

function renderPresence() {
  $('presence').innerHTML = presenceUsers.map((u) => {
    const where = u.cursor === null ? '' : ' · caractere ' + u.cursor;
    return `<span class="avatar" style="background:${u.color}" title="${esc(u.name)} (${u.role})${where}">${esc(u.name.slice(0, 1).toUpperCase())}</span>`;
  }).join('');
}

// Desenha os cursores/seleções remotos atrás do texto (texto transparente,
// só as marquinhas coloridas aparecem).
function renderBackdrop() {
  if (!state) return;
  const chars = Array.from(CRDT.text(state));
  const others = presenceUsers.filter((u) => u.username !== me.username && u.cursor !== null);
  if (!others.length) { $('backdrop-text').innerHTML = esc(chars.join('')) + '\n'; return; }

  const caretAt = new Map();
  const selRanges = [];
  for (const u of others) {
    const a = Math.min(u.cursor, u.selEnd ?? u.cursor);
    const b = Math.max(u.cursor, u.selEnd ?? u.cursor);
    if (b > a) selRanges.push({ a, b, color: u.color });
    caretAt.set(u.cursor, u);
  }
  let html = '';
  for (let i = 0; i <= chars.length; i++) {
    const u = caretAt.get(i);
    if (u) html += `<span class="remote-caret" style="border-color:${u.color}"><span class="flag" style="background:${u.color}">${esc(u.name)}</span></span>`;
    if (i < chars.length) {
      const sel = selRanges.find((r) => i >= r.a && i < r.b);
      html += sel
        ? `<span class="remote-sel" style="background:${sel.color}33">${esc(chars[i])}</span>`
        : esc(chars[i]);
    }
  }
  $('backdrop-text').innerHTML = html + '\n';
}

// Título
let titleTimer = null;
$('doc-title').addEventListener('input', () => {
  clearTimeout(titleTimer);
  titleTimer = setTimeout(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'title', title: $('doc-title').value }));
    }
  }, 500);
});

// ------------------------------------------------------------------ comentários
$('btn-comments').addEventListener('click', () => {
  const panel = $('comments-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) updateCommentQuote();
});

function updateCommentQuote() {
  const editor = $('editor');
  const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd).trim();
  const quote = $('comment-quote');
  if (selected) {
    quote.textContent = '“' + (selected.length > 90 ? selected.slice(0, 90) + '…' : selected) + '”';
    quote.hidden = false;
    quote.dataset.text = selected;
  } else {
    quote.hidden = true;
    quote.dataset.text = '';
  }
}
document.addEventListener('selectionchange', () => {
  if (!$('comments-panel').hidden) updateCommentQuote();
});

function renderComments() {
  const open = comments.filter((c) => !c.resolved).length;
  const pill = $('comment-count');
  pill.textContent = open;
  pill.hidden = open === 0;
  $('comments-list').innerHTML = comments.length ? comments.map((c) => `
    <article class="comment ${c.resolved ? 'resolved' : ''}">
      <header>
        <span class="avatar" style="background:${c.color}">${esc(c.name.slice(0, 1).toUpperCase())}</span>
        <strong>${esc(c.name)}</strong>
        <time>${new Date(c.at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time>
      </header>
      ${c.quote ? `<div class="quote">“${esc(c.quote)}”</div>` : ''}
      <p>${esc(c.text)}</p>
      <button type="button" class="link-btn resolve-btn" data-resolve="${c.id}">
        ${c.resolved ? 'reabrir' : 'marcar como resolvido'}
      </button>
    </article>`).join('')
    : '<p style="color:var(--ink-soft)">Nenhum comentário ainda. Selecione um trecho e comente.</p>';
  $('comments-list').querySelectorAll('[data-resolve]').forEach((el) =>
    el.addEventListener('click', () => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'comment-resolve', id: el.dataset.resolve }));
      }
    }));
}

$('comment-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('comment-input').value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'comment', text, quote: $('comment-quote').dataset.text || '' }));
  $('comment-input').value = '';
});

// ------------------------------------------------------------------ compartilhar
$('btn-share').addEventListener('click', async () => {
  $('share-modal').hidden = false;
  $('share-error').hidden = true;
  await renderShareList();
});
async function renderShareList() {
  const { doc } = await api('/api/docs/' + currentDocId);
  const rows = [{ username: doc.owner, role: 'dono' }, ...doc.shares];
  $('share-list').innerHTML = rows.map((r) => `
    <div class="share-row">
      <span class="avatar" style="background:${colorFor(r.username)}">${esc(r.username.slice(0, 1).toUpperCase())}</span>
      <div class="who"><strong>@${esc(r.username)}</strong><small>${r.role}</small></div>
      ${r.role !== 'dono' ? `<button type="button" class="link-btn" data-unshare="${esc(r.username)}">remover</button>` : ''}
    </div>`).join('');
  $('share-list').querySelectorAll('[data-unshare]').forEach((el) =>
    el.addEventListener('click', async () => {
      await api('/api/docs/' + currentDocId + '/share', {
        method: 'DELETE', body: JSON.stringify({ username: el.dataset.unshare }),
      });
      renderShareList();
      loadDocs();
    }));
}
function colorFor(username) {
  const colors = ['#e4572e', '#177e70', '#31579e', '#b5179e', '#e9a03b', '#4361ee', '#2a9d8f', '#d62828'];
  let h = 0;
  for (const c of username) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return colors[h % colors.length];
}
$('share-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('share-error').hidden = true;
  try {
    await api('/api/docs/' + currentDocId + '/share', {
      method: 'POST',
      body: JSON.stringify({ username: $('share-username').value.trim(), role: $('share-role').value }),
    });
    $('share-username').value = '';
    renderShareList();
    loadDocs();
    toast('Acesso liberado');
  } catch (err) {
    $('share-error').textContent = err.message;
    $('share-error').hidden = false;
  }
});
$('btn-delete-doc').addEventListener('click', async () => {
  if (!confirm('Apagar este documento pra todo mundo? Não tem volta.')) return;
  await api('/api/docs/' + currentDocId, { method: 'DELETE' });
  $('share-modal').hidden = true;
  currentDocId = null;
  $('editor-wrap').hidden = true;
  $('empty-state').hidden = false;
  await loadDocs();
  if (docs.length) openDoc(docs[0].id);
});

// ------------------------------------------------------------------ histórico
$('btn-history').addEventListener('click', async () => {
  $('history-modal').hidden = false;
  selectedHistoryRev = null;
  $('btn-restore').hidden = true;
  $('history-text').textContent = 'Selecione uma versão pra ver o texto dela.';
  const { history } = await api('/api/docs/' + currentDocId + '/history');
  $('history-list').innerHTML = history.slice().reverse().map((h) => `
    <button type="button" class="history-item" data-rev="${h.rev}">
      <strong>Versão ${h.rev}</strong> · ${esc(h.summary)}
      <small>@${esc(h.author)} · ${new Date(h.at).toLocaleString('pt-BR')}</small>
    </button>`).join('');
  $('history-list').querySelectorAll('[data-rev]').forEach((el) =>
    el.addEventListener('click', async () => {
      $('history-list').querySelectorAll('.history-item').forEach((x) => x.classList.remove('active'));
      el.classList.add('active');
      selectedHistoryRev = Number(el.dataset.rev);
      const { version } = await api('/api/docs/' + currentDocId + '/version?rev=' + selectedHistoryRev);
      $('history-text').textContent = version.text || '(documento vazio nesta versão)';
      $('btn-restore').hidden = role === 'leitor';
    }));
});
$('btn-restore').addEventListener('click', async () => {
  if (selectedHistoryRev === null) return;
  if (!confirm('Restaurar a versão ' + selectedHistoryRev + '? O texto atual vira histórico, nada se perde.')) return;
  await api('/api/docs/' + currentDocId + '/restore', {
    method: 'POST', body: JSON.stringify({ rev: selectedHistoryRev }),
  });
  $('history-modal').hidden = true;
});

document.querySelectorAll('.modal-close').forEach((btn) =>
  btn.addEventListener('click', () => { btn.closest('.modal-backdrop').hidden = true; }));
document.querySelectorAll('.modal-backdrop').forEach((bd) =>
  bd.addEventListener('click', (e) => { if (e.target === bd) bd.hidden = true; }));

// ------------------------------------------------------------------ boot
(async () => {
  if (!token) return;
  try {
    const data = await api('/api/me');
    me = data.user;
    enterApp();
  } catch (_) {
    localStorage.removeItem('cotexto-token');
    token = null;
  }
})();
