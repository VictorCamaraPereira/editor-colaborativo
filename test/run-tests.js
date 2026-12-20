'use strict';
/*
 * Testes de verdade, sem framework: sobe o servidor num porto livre com
 * banco temporário, conecta clientes WebSocket reais (o WebSocket global
 * do Node 22+) e confere comportamento de ponta a ponta.
 * Rodar: npm test   (ou: node test/run-tests.js)
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CRDT = require('../src/crdt');

let passed = 0;
function ok(cond, label) {
  if (!cond) throw new Error('FALHOU: ' + label);
  passed++;
  console.log('  ok -', label);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------- CRDT puro
function testCrdtConvergence() {
  console.log('\n[CRDT] convergência com edição simultânea');
  // Duas réplicas começam iguais...
  const base = CRDT.createState();
  const seed = CRDT.makeInserts(base, 'seed', 0, 'ola mundo');
  seed.forEach((n) => CRDT.applyInsert(base, n));

  const a = CRDT.deserialize(CRDT.serialize(base));
  const b = CRDT.deserialize(CRDT.serialize(base));

  // ...e editam AO MESMO TEMPO, sem ver a edição um do outro:
  // A insere "AAA " no começo; B insere "BBB " também no começo e apaga "mundo".
  const aOps = CRDT.makeInserts(a, 'alice', 0, 'AAA ');
  aOps.forEach((n) => CRDT.applyInsert(a, n));
  const bIns = CRDT.makeInserts(b, 'bob', 0, 'BBB ');
  bIns.forEach((n) => CRDT.applyInsert(b, n));
  const bDel = CRDT.idsInRange(b, 8, 13); // "mundo" depois do "BBB "
  bDel.forEach((id) => CRDT.applyDelete(b, id));

  // Troca de operações em ordem EMBARALHADA e com duplicata (rede real).
  const toA = [...bIns].reverse();
  toA.forEach((n) => CRDT.applyInsert(a, n));
  bDel.forEach((id) => CRDT.applyDelete(a, id));
  bIns.forEach((n) => CRDT.applyInsert(a, n)); // duplicata: idempotente

  const toB = [...aOps].reverse(); // filhos antes dos pais!
  toB.forEach((n) => CRDT.applyInsert(b, n));

  ok(CRDT.text(a) === CRDT.text(b), 'réplicas convergem pro mesmo texto: "' + CRDT.text(a) + '"');
  ok(CRDT.text(a).includes('AAA') && CRDT.text(a).includes('BBB'), 'nenhuma inserção simultânea se perdeu');
  ok(!CRDT.text(a).includes('mundo'), 'delete concorrente foi respeitado dos dois lados');
  ok(CRDT.text(a).includes('ola'), 'texto original que ninguém apagou continua lá');

  // Delete chegando ANTES do insert do mesmo caractere.
  const c = CRDT.createState();
  const ghost = CRDT.makeInserts(CRDT.createState(), 'x', 0, 'z')[0];
  CRDT.applyDelete(c, ghost.id);
  CRDT.applyInsert(c, ghost);
  ok(CRDT.text(c) === '', 'delete que chega antes do insert ainda apaga o caractere');

  // Diff do textarea.
  const d = CRDT.diffText('ola mundo', 'ola, mundo');
  ok(d.start === 3 && d.removed === 0 && d.inserted === ',', 'diff detecta inserção no meio');
  const d2 = CRDT.diffText('abcdef', 'abXYef');
  ok(d2.start === 2 && d2.removed === 2 && d2.inserted === 'XY', 'diff troca trecho do meio');
}

// ---------------------------------------------------------- servidor real
function startServer(dataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: '0', DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk;
      const m = out.match(/localhost:(\d+)/);
      if (m) resolve({ proc, port: Number(m[1]) });
    });
    proc.stderr.on('data', (chunk) => process.stderr.write('[servidor] ' + chunk));
    proc.on('exit', (code) => reject(new Error('servidor saiu com código ' + code)));
    setTimeout(() => reject(new Error('servidor não subiu em 10s')), 10000);
  });
}

async function api(port, method, pathname, body, token) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// Cliente WebSocket de teste com réplica CRDT própria, igual ao navegador.
class TestClient {
  constructor(port, token, docId, username) {
    this.username = username;
    this.site = username + '-test';
    this.messages = [];
    this.waiters = [];
    this.state = null;
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}&doc=${docId}`);
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      this.messages.push(msg);
      if (msg.type === 'init') this.state = CRDT.deserialize(msg.nodes);
      if (msg.type === 'op' && this.state) {
        (msg.inserts || []).forEach((n) => CRDT.applyInsert(this.state, n));
        (msg.deletes || []).forEach((id) => CRDT.applyDelete(this.state, id));
      }
      if (msg.type === 'reset') this.state = CRDT.deserialize(msg.nodes);
      this.waiters = this.waiters.filter((w) => !w(msg));
    };
  }
  waitFor(pred, label, timeout = 5000) {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout esperando: ' + label)), timeout);
      this.waiters.push((msg) => {
        if (pred(msg)) { clearTimeout(timer); resolve(msg); return true; }
        return false;
      });
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  type(index, text) {
    const inserts = CRDT.makeInserts(this.state, this.site, index, text);
    inserts.forEach((n) => CRDT.applyInsert(this.state, n));
    this.send({ type: 'op', inserts, deletes: [] });
    return inserts;
  }
  get text() { return CRDT.text(this.state); }
  close() { try { this.ws.close(); } catch (_) { /* ok */ } }
}

async function testServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotexto-test-'));
  let { proc, port } = await startServer(dataDir);
  console.log('\n[servidor] subiu na porta', port, 'banco em', dataDir);

  try {
    // cadastro + login
    for (const u of ['dono1', 'editora1', 'leitor1']) {
      const r = await api(port, 'POST', '/api/register', { username: u, password: 'segredo1', name: u });
      ok(r.status === 201, 'cadastro de ' + u);
    }
    const dup = await api(port, 'POST', '/api/register', { username: 'dono1', password: 'segredo1' });
    ok(dup.status === 409, 'cadastro duplicado é recusado (409)');
    const bad = await api(port, 'POST', '/api/login', { username: 'dono1', password: 'errada' });
    ok(bad.status === 401, 'senha errada é recusada (401)');

    const tokens = {};
    for (const u of ['dono1', 'editora1', 'leitor1']) {
      const r = await api(port, 'POST', '/api/login', { username: u, password: 'segredo1' });
      ok(r.status === 200 && r.data.token, 'login de ' + u);
      tokens[u] = r.data.token;
    }

    // documento + compartilhamento com papéis
    const created = await api(port, 'POST', '/api/docs', { title: 'Doc de teste' }, tokens.dono1);
    ok(created.status === 201, 'dono cria documento');
    const docId = created.data.doc.id;

    const shareBad = await api(port, 'POST', `/api/docs/${docId}/share`,
      { username: 'editora1', role: 'editor' }, tokens.editora1);
    ok(shareBad.status === 404 || shareBad.status === 403, 'quem não é dono não compartilha');

    ok((await api(port, 'POST', `/api/docs/${docId}/share`,
      { username: 'editora1', role: 'editor' }, tokens.dono1)).status === 200, 'dono compartilha como editor');
    ok((await api(port, 'POST', `/api/docs/${docId}/share`,
      { username: 'leitor1', role: 'leitor' }, tokens.dono1)).status === 200, 'dono compartilha como leitor');

    // 2 clientes simultâneos editando o mesmo documento
    console.log('\n[tempo real] dois clientes editando ao mesmo tempo');
    const dono = new TestClient(port, tokens.dono1, docId, 'dono1');
    const editora = new TestClient(port, tokens.editora1, docId, 'editora1');
    const initDono = await dono.waitFor((m) => m.type === 'init', 'init dono');
    const initEditora = await editora.waitFor((m) => m.type === 'init', 'init editora');
    ok(initDono.role === 'dono' && initEditora.role === 'editor', 'papéis chegam certos no init');

    // presença: os dois se veem
    const pres = await dono.waitFor(
      (m) => m.type === 'presence' && m.users.length === 2, 'presença com 2 pessoas');
    ok(pres.users.map((u) => u.username).sort().join() === 'dono1,editora1', 'presença lista os dois conectados');

    // digitação simultânea no MESMO ponto (começo), sem esperar um ao outro
    dono.type(0, 'Texto do dono. ');
    editora.type(0, 'Texto da editora. ');
    await dono.waitFor((m) => m.type === 'op' && m.by === 'editora1', 'dono recebe op da editora');
    await editora.waitFor((m) => m.type === 'op' && m.by === 'dono1', 'editora recebe op do dono');
    await sleep(150);
    ok(dono.text === editora.text, 'clientes convergem: "' + dono.text + '"');
    ok(dono.text.includes('Texto do dono.') && dono.text.includes('Texto da editora.'),
      'os dois textos simultâneos estão inteiros, sem misturar letra a letra');

    // presença com cursor
    editora.send({ type: 'presence', cursor: 5, selEnd: 9 });
    const presCursor = await dono.waitFor(
      (m) => m.type === 'presence' && m.users.some((u) => u.username === 'editora1' && u.cursor === 5),
      'cursor remoto');
    ok(!!presCursor, 'cursor da editora chega pro dono (posição 5, seleção até 9)');

    // leitor: lê e comenta, mas NÃO edita
    console.log('\n[permissões] leitor não edita, mas comenta');
    const leitor = new TestClient(port, tokens.leitor1, docId, 'leitor1');
    const initLeitor = await leitor.waitFor((m) => m.type === 'init', 'init leitor');
    ok(initLeitor.role === 'leitor', 'leitor entra com papel leitor');
    ok(leitor.text === dono.text, 'leitor recebe o texto atual completo');

    const textBefore = dono.text;
    leitor.type(0, 'INVASÃO ');
    const err = await leitor.waitFor((m) => m.type === 'error' && m.code === 'readonly', 'erro readonly');
    ok(!!err, 'servidor recusa edição do leitor');
    await sleep(200);
    ok(dono.text === textBefore, 'texto dos outros não mudou com a tentativa do leitor');

    leitor.send({ type: 'comment', text: 'Gostei desse trecho!', quote: 'Texto do dono.' });
    const comment = await dono.waitFor((m) => m.type === 'comment', 'comentário do leitor');
    ok(comment.comment.text === 'Gostei desse trecho!' && comment.comment.quote === 'Texto do dono.',
      'comentário do leitor (com citação) chega em tempo real');

    dono.send({ type: 'comment-resolve', id: comment.comment.id });
    const resolved = await editora.waitFor((m) => m.type === 'comment-resolved', 'resolver comentário');
    ok(resolved.resolved === true, 'resolver comentário propaga pra todo mundo');

    // histórico e restauração
    console.log('\n[histórico] versões e restauração');
    const hist = await api(port, 'GET', `/api/docs/${docId}/history`, null, tokens.dono1);
    ok(hist.data.history.length >= 3, 'histórico tem as revisões (' + hist.data.history.length + ')');
    const firstTextRev = hist.data.history.find((h) => h.rev === 1);
    ok(!!firstTextRev, 'versão 1 existe no histórico');
    const v1 = await api(port, 'GET', `/api/docs/${docId}/version?rev=1`, null, tokens.leitor1);
    ok(v1.status === 200 && typeof v1.data.version.text === 'string', 'leitor consegue ver versão antiga');

    const restoreForbidden = await api(port, 'POST', `/api/docs/${docId}/restore`, { rev: 1 }, tokens.leitor1);
    ok(restoreForbidden.status === 403, 'leitor não restaura versão (403)');

    const restore = await api(port, 'POST', `/api/docs/${docId}/restore`, { rev: 1 }, tokens.editora1);
    ok(restore.status === 200, 'editora restaura a versão 1');
    await dono.waitFor((m) => m.type === 'reset', 'reset pós-restauração');
    await sleep(150);
    ok(dono.text === v1.data.version.text, 'texto volta a ser o da versão 1: "' + dono.text + '"');
    ok(editora.text === dono.text && leitor.text === dono.text, 'todos os clientes acompanham a restauração');

    const hist2 = await api(port, 'GET', `/api/docs/${docId}/history`, null, tokens.dono1);
    ok(hist2.data.history.length === hist.data.history.length + 1,
      'restaurar cria revisão nova em vez de apagar o passado');

    dono.close(); editora.close(); leitor.close();
    await sleep(300);

    // persistência: mata o servidor e sobe de novo com o mesmo banco
    console.log('\n[persistência] reiniciar o servidor não perde nada');
    proc.kill('SIGKILL');
    await sleep(300);
    ({ proc, port } = await startServer(dataDir));
    const relogin = await api(port, 'POST', '/api/login', { username: 'dono1', password: 'segredo1' });
    ok(relogin.status === 200, 'conta continua existindo depois do restart');
    const docs = await api(port, 'GET', '/api/docs', null, relogin.data.token);
    const doc = docs.data.docs.find((d) => d.id === docId);
    ok(!!doc && doc.title === 'Doc de teste', 'documento continua lá depois do restart');
    const again = new TestClient(port, relogin.data.token, docId, 'dono1');
    await again.waitFor((m) => m.type === 'init', 'init pós-restart');
    ok(again.text === v1.data.version.text, 'texto persistido em arquivo confere: "' + again.text + '"');
    again.close();
  } finally {
    proc.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  try {
    testCrdtConvergence();
    await testServer();
    console.log('\nTODOS OS TESTES PASSARAM (' + passed + ' verificações)');
  } catch (err) {
    console.error('\n' + err.message);
    process.exit(1);
  }
})();
