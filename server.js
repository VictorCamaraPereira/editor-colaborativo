'use strict';
/*
 * CoTexto — editor colaborativo em tempo real, educacional.
 *
 * Servidor Node puro, ZERO dependência externa:
 * - HTTP + arquivos estáticos na mão (módulo http)
 * - WebSocket implementado em src/ws.js (RFC 6455)
 * - Sincronização por CRDT (src/crdt.js, mesmo código no navegador)
 * - Persistência em um arquivo JSON (data/db.json), escrita atômica
 *   (escreve num .tmp e renomeia — se cair no meio, o arquivo velho fica)
 * - Senha com scrypt (módulo crypto), sessão por token aleatório
 *   guardado só como hash SHA-256 no banco
 *
 * Papéis por documento:
 * - dono:   tudo (editar, comentar, compartilhar, apagar, restaurar)
 * - editor: editar, comentar, restaurar versão
 * - leitor: ler e comentar (não edita o texto)
 *
 * Rodar:  node server.js        (PORT e DATA_DIR são variáveis de ambiente)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const CRDT = require('./src/crdt');
const { handleUpgrade } = require('./src/ws');

const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 4318;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const HISTORY_LIMIT = 300;
const COLORS = ['#e4572e', '#177e70', '#31579e', '#b5179e', '#e9a03b', '#4361ee', '#2a9d8f', '#d62828'];

// ---------------------------------------------------------------- banco
let db = { users: {}, docs: {}, sessions: {} };

function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
let saveTimer = null;
function saveDbSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { saveDb(); } catch (e) { console.error('erro ao salvar:', e.message); } }, 150);
}

function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db.users = db.users || {}; db.docs = db.docs || {}; db.sessions = db.sessions || {};
  } catch (_) {
    db = { users: {}, docs: {}, sessions: {} };
    seed();
    saveDb();
  }
}

// Contas e documento de exemplo pra testar em 2 abas sem cadastrar ninguém.
// Senha de todos: 123456 (só pra estudo local — apague o data/db.json pra zerar).
function seed() {
  for (const [username, name] of [['victor', 'Victor'], ['ana', 'Ana'], ['leo', 'Leo']]) {
    db.users[username] = { username, name, pass: hashPassword('123456'), createdAt: Date.now() };
  }
  const state = CRDT.createState();
  const welcome =
    'Bem-vindo ao CoTexto!\n\n' +
    'Este documento está compartilhado: Victor é o dono, Ana é editora e Leo é leitor.\n' +
    'Abra em duas abas (ou dois navegadores), entre com contas diferentes e digite ' +
    'ao mesmo tempo nos dois lados — o texto converge sem ninguém perder o que escreveu.\n\n' +
    'Experimente também: selecionar um trecho e comentar, ver o histórico de versões ' +
    'e restaurar uma versão antiga.';
  for (const node of CRDT.makeInserts(state, 'victor-seed', 0, welcome)) CRDT.applyInsert(state, node);
  const id = newId();
  db.docs[id] = {
    id,
    title: 'Documento de exemplo',
    owner: 'victor',
    shares: { ana: 'editor', leo: 'leitor' },
    nodes: CRDT.serialize(state),
    rev: 1,
    history: [{ rev: 1, author: 'victor', at: Date.now(), summary: 'documento criado', text: welcome }],
    comments: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

// ---------------------------------------------------------------- util
function newId() { return crypto.randomBytes(8).toString('hex'); }

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function checkPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}
function tokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }

function roleOf(doc, username) {
  if (!doc || !username) return null;
  if (doc.owner === username) return 'dono';
  return doc.shares[username] || null;
}
function colorOf(username) {
  let h = 0;
  for (const c of username) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}
function publicUser(u) { return { username: u.username, name: u.name, color: colorOf(u.username) }; }
function docMeta(doc, username) {
  return {
    id: doc.id, title: doc.title, owner: doc.owner, role: roleOf(doc, username),
    rev: doc.rev, updatedAt: doc.updatedAt,
    shares: Object.entries(doc.shares).map(([u, role]) => ({ username: u, role })),
  };
}

// Estados CRDT em memória por documento (o db guarda a forma serializada).
const docStates = new Map();
function stateOf(doc) {
  if (!docStates.has(doc.id)) docStates.set(doc.id, CRDT.deserialize(doc.nodes));
  return docStates.get(doc.id);
}
function syncDocNodes(doc) { doc.nodes = CRDT.serialize(stateOf(doc)); }

// ---------------------------------------------------------------- HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 512 * 1024) { reject(new Error('corpo grande demais')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (_) { reject(new Error('JSON inválido')); }
    });
    req.on('error', reject);
  });
}
function authUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  const username = db.sessions[tokenHash(token)];
  return username ? db.users[username] || null : null;
}

function serveStatic(req, res, pathname) {
  let file;
  if (pathname === '/') file = path.join(PUBLIC_DIR, 'index.html');
  else if (pathname === '/shared/crdt.js') file = path.join(__dirname, 'src', 'crdt.js');
  else file = path.join(PUBLIC_DIR, pathname);
  const normalized = path.normalize(file);
  if (!normalized.startsWith(PUBLIC_DIR) && !normalized.endsWith(path.join('src', 'crdt.js'))) {
    res.writeHead(403); return res.end('proibido');
  }
  fs.readFile(normalized, (err, data) => {
    if (err) { res.writeHead(404); return res.end('não encontrado'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(normalized)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

async function handleApi(req, res, pathname) {
  const parts = pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

  if (method === 'POST' && pathname === '/api/register') {
    const { username, password, name } = await readBody(req);
    const u = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{3,24}$/.test(u)) return sendJson(res, 400, { error: 'usuário: 3 a 24 letras/números, sem espaço' });
    if (!password || String(password).length < 6) return sendJson(res, 400, { error: 'senha com pelo menos 6 caracteres' });
    if (db.users[u]) return sendJson(res, 409, { error: 'esse usuário já existe' });
    db.users[u] = { username: u, name: String(name || u).slice(0, 40), pass: hashPassword(String(password)), createdAt: Date.now() };
    saveDbSoon();
    return sendJson(res, 201, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/login') {
    const { username, password } = await readBody(req);
    const u = String(username || '').trim().toLowerCase();
    const user = db.users[u];
    if (!user || !checkPassword(String(password || ''), user.pass)) {
      return sendJson(res, 401, { error: 'usuário ou senha errados' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[tokenHash(token)] = u;
    saveDbSoon();
    return sendJson(res, 200, { token, user: publicUser(user) });
  }

  const me = authUser(req);
  if (!me) return sendJson(res, 401, { error: 'faça login primeiro' });

  if (method === 'GET' && pathname === '/api/me') return sendJson(res, 200, { user: publicUser(me) });

  if (method === 'GET' && pathname === '/api/docs') {
    const list = Object.values(db.docs)
      .filter((d) => roleOf(d, me.username))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((d) => docMeta(d, me.username));
    return sendJson(res, 200, { docs: list });
  }

  if (method === 'POST' && pathname === '/api/docs') {
    const { title } = await readBody(req);
    const id = newId();
    const doc = {
      id, title: String(title || 'Sem título').slice(0, 120), owner: me.username,
      shares: {}, nodes: [], rev: 0, comments: [],
      history: [{ rev: 0, author: me.username, at: Date.now(), summary: 'documento criado', text: '' }],
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    db.docs[id] = doc;
    saveDbSoon();
    return sendJson(res, 201, { doc: docMeta(doc, me.username) });
  }

  // /api/docs/:id[/share|/history|/restore]
  if (parts[1] === 'docs' && parts[2]) {
    const doc = db.docs[parts[2]];
    const role = roleOf(doc, me.username);
    if (!doc || !role) return sendJson(res, 404, { error: 'documento não encontrado (ou sem acesso)' });

    if (method === 'GET' && parts.length === 3) return sendJson(res, 200, { doc: docMeta(doc, me.username) });

    if (method === 'DELETE' && parts.length === 3) {
      if (role !== 'dono') return sendJson(res, 403, { error: 'só o dono apaga o documento' });
      delete db.docs[doc.id];
      docStates.delete(doc.id);
      broadcast(doc.id, { type: 'doc-deleted' });
      saveDbSoon();
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && parts[3] === 'share') {
      if (role !== 'dono') return sendJson(res, 403, { error: 'só o dono compartilha' });
      const { username, role: newRole } = await readBody(req);
      const target = String(username || '').trim().toLowerCase();
      if (!db.users[target]) return sendJson(res, 404, { error: 'usuário não existe (ele precisa se cadastrar antes)' });
      if (target === doc.owner) return sendJson(res, 400, { error: 'o dono já tem acesso total' });
      if (!['editor', 'leitor'].includes(newRole)) return sendJson(res, 400, { error: 'papel deve ser editor ou leitor' });
      doc.shares[target] = newRole;
      doc.updatedAt = Date.now();
      saveDbSoon();
      broadcast(doc.id, { type: 'shares', shares: docMeta(doc, me.username).shares });
      return sendJson(res, 200, { doc: docMeta(doc, me.username) });
    }

    if (method === 'DELETE' && parts[3] === 'share') {
      if (role !== 'dono') return sendJson(res, 403, { error: 'só o dono remove acesso' });
      const { username } = await readBody(req);
      delete doc.shares[String(username || '').toLowerCase()];
      saveDbSoon();
      return sendJson(res, 200, { doc: docMeta(doc, me.username) });
    }

    if (method === 'GET' && parts[3] === 'history') {
      return sendJson(res, 200, {
        history: doc.history.map(({ rev, author, at, summary }) => ({ rev, author, at, summary })),
      });
    }
    if (method === 'GET' && parts[3] === 'version') {
      const rev = Number(new URL(req.url, 'http://x').searchParams.get('rev'));
      const entry = doc.history.find((h) => h.rev === rev);
      if (!entry) return sendJson(res, 404, { error: 'versão não encontrada' });
      return sendJson(res, 200, { version: entry });
    }

    if (method === 'POST' && parts[3] === 'restore') {
      if (role === 'leitor') return sendJson(res, 403, { error: 'leitor não restaura versão' });
      const { rev } = await readBody(req);
      const entry = doc.history.find((h) => h.rev === Number(rev));
      if (!entry) return sendJson(res, 404, { error: 'versão não encontrada' });
      restoreVersion(doc, me.username, entry);
      return sendJson(res, 200, { ok: true, rev: doc.rev });
    }
  }

  return sendJson(res, 404, { error: 'rota não encontrada' });
}

// Restaurar = nova revisão: apaga tudo que está visível e insere o texto
// da versão antiga como nós novos. O histórico antigo continua intacto —
// restaurar nunca destrói o passado, só cria um presente novo.
function restoreVersion(doc, username, entry) {
  const state = stateOf(doc);
  for (const node of CRDT.visibleNodes(state)) CRDT.applyDelete(state, node.id);
  const site = username + '-restore-' + newId().slice(0, 6);
  for (const node of CRDT.makeInserts(state, site, 0, entry.text)) CRDT.applyInsert(state, node);
  doc.rev += 1;
  doc.updatedAt = Date.now();
  doc.history.push({
    rev: doc.rev, author: username, at: Date.now(),
    summary: 'restaurou a versão ' + entry.rev, text: entry.text,
  });
  trimHistory(doc);
  syncDocNodes(doc);
  saveDbSoon();
  broadcast(doc.id, { type: 'reset', nodes: doc.nodes, rev: doc.rev, by: username });
}

function trimHistory(doc) {
  if (doc.history.length > HISTORY_LIMIT) doc.history = doc.history.slice(-HISTORY_LIMIT);
}

// ---------------------------------------------------------------- WebSocket
// salas: docId -> Set de clientes { conn, user, role, cursor, selEnd }
const rooms = new Map();
function roomOf(docId) {
  if (!rooms.has(docId)) rooms.set(docId, new Set());
  return rooms.get(docId);
}
function broadcast(docId, msg, except) {
  for (const client of roomOf(docId)) {
    if (client !== except) client.conn.send(msg);
  }
}
function presenceList(docId) {
  return Array.from(roomOf(docId)).map((c) => ({
    username: c.user.username, name: c.user.name, color: colorOf(c.user.username),
    role: c.role, cursor: c.cursor, selEnd: c.selEnd,
  }));
}
function broadcastPresence(docId) {
  broadcast(docId, { type: 'presence', users: presenceList(docId) });
}

function handleWsMessage(client, doc, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }
  const role = roleOf(doc, client.user.username); // relê: o dono pode ter mudado o papel
  if (!role) { client.conn.send({ type: 'error', error: 'sem acesso a este documento' }); client.conn.close(); return; }
  client.role = role;

  if (msg.type === 'op') {
    if (role === 'leitor') {
      client.conn.send({ type: 'error', error: 'leitor não pode editar o texto', code: 'readonly' });
      return;
    }
    const inserts = Array.isArray(msg.inserts) ? msg.inserts : [];
    const deletes = Array.isArray(msg.deletes) ? msg.deletes : [];
    if (inserts.length > 5000 || deletes.length > 5000) {
      client.conn.send({ type: 'error', error: 'operação grande demais' });
      return;
    }
    const state = stateOf(doc);
    let changed = 0;
    for (const node of inserts) {
      // Validação mínima: formato certo e caractere único (code point).
      if (!node || typeof node.id !== 'string' || typeof node.site !== 'string' ||
          typeof node.counter !== 'number' || Array.from(String(node.ch || '')).length !== 1 ||
          node.id !== node.site + ':' + node.counter) continue;
      if (CRDT.applyInsert(state, node)) changed++;
    }
    for (const id of deletes) {
      if (typeof id === 'string' && CRDT.applyDelete(state, id)) changed++;
    }
    if (!changed) { client.conn.send({ type: 'ack', rev: doc.rev }); return; }

    doc.rev += 1;
    doc.updatedAt = Date.now();
    const parts = [];
    if (inserts.length) parts.push('+' + inserts.length + ' caractere' + (inserts.length > 1 ? 's' : ''));
    if (deletes.length) parts.push('-' + deletes.length + ' caractere' + (deletes.length > 1 ? 's' : ''));
    doc.history.push({
      rev: doc.rev, author: client.user.username, at: Date.now(),
      summary: parts.join(' '), text: CRDT.text(state),
    });
    trimHistory(doc);
    syncDocNodes(doc);
    saveDbSoon();
    client.conn.send({ type: 'ack', rev: doc.rev });
    broadcast(doc.id, {
      type: 'op', inserts, deletes, rev: doc.rev, by: client.user.username,
    }, client);
    return;
  }

  if (msg.type === 'presence') {
    client.cursor = Number.isInteger(msg.cursor) ? msg.cursor : null;
    client.selEnd = Number.isInteger(msg.selEnd) ? msg.selEnd : null;
    broadcastPresence(doc.id);
    return;
  }

  if (msg.type === 'comment') {
    const text = String(msg.text || '').trim().slice(0, 1000);
    if (!text) return;
    const comment = {
      id: newId(), author: client.user.username, name: client.user.name,
      color: colorOf(client.user.username), text,
      quote: String(msg.quote || '').slice(0, 200),
      at: Date.now(), resolved: false,
    };
    doc.comments.push(comment);
    doc.updatedAt = Date.now();
    saveDbSoon();
    broadcast(doc.id, { type: 'comment', comment }); // inclui quem comentou (confirmação)
    return;
  }

  if (msg.type === 'comment-resolve') {
    const comment = doc.comments.find((c) => c.id === msg.id);
    if (!comment) return;
    if (comment.author !== client.user.username && role === 'leitor') {
      client.conn.send({ type: 'error', error: 'só o autor, editor ou dono resolve o comentário' });
      return;
    }
    comment.resolved = !comment.resolved;
    saveDbSoon();
    broadcast(doc.id, { type: 'comment-resolved', id: comment.id, resolved: comment.resolved });
    return;
  }

  if (msg.type === 'title') {
    if (role === 'leitor') {
      client.conn.send({ type: 'error', error: 'leitor não renomeia o documento', code: 'readonly' });
      return;
    }
    doc.title = String(msg.title || 'Sem título').slice(0, 120);
    doc.updatedAt = Date.now();
    saveDbSoon();
    broadcast(doc.id, { type: 'title', title: doc.title }, client);
  }
}

// ---------------------------------------------------------------- sobe
loadDb();

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch((err) => sendJson(res, 400, { error: err.message }));
  } else {
    serveStatic(req, res, pathname);
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const token = url.searchParams.get('token') || '';
  const username = db.sessions[tokenHash(token)];
  const user = username ? db.users[username] : null;
  const doc = db.docs[url.searchParams.get('doc') || ''];
  const role = user && doc ? roleOf(doc, user.username) : null;
  if (!user || !doc || !role) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }

  const conn = handleUpgrade(req, socket);
  if (!conn) return;
  const client = { conn, user, role, cursor: null, selEnd: null };
  roomOf(doc.id).add(client);

  conn.send({
    type: 'init',
    doc: docMeta(doc, user.username),
    role,
    nodes: doc.nodes,
    comments: doc.comments,
    rev: doc.rev,
    you: publicUser(user),
  });
  broadcastPresence(doc.id);

  conn.onMessage = (raw) => {
    if (!db.docs[doc.id]) { conn.send({ type: 'error', error: 'documento apagado' }); conn.close(); return; }
    handleWsMessage(client, doc, raw);
  };
  conn.onClose = () => {
    roomOf(doc.id).delete(client);
    broadcastPresence(doc.id);
  };
});

server.listen(PORT, () => {
  console.log('CoTexto ouvindo em http://localhost:' + server.address().port);
});
