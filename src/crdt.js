'use strict';
/*
 * CRDT de texto simplificado (estilo RGA — Replicated Growable Array).
 *
 * A ideia, em português claro:
 * - Cada caractere digitado vira um "nó" com identidade própria e única:
 *   id = "site:contador" (site = quem digitou, contador = relógio lógico).
 * - Cada nó guarda quem é o seu "pai": o caractere que estava logo antes
 *   dele no momento da digitação (null = começo do documento).
 * - Apagar não remove o nó: só marca deleted = true (túmulo/tombstone).
 *   É isso que permite apagar algo que outra pessoa ainda nem recebeu.
 * - A ordem final do texto é calculada sempre do mesmo jeito em todo
 *   mundo: anda pela árvore a partir da raiz, filhos ordenados do maior
 *   contador para o menor (desempate pelo nome do site). Como a regra é
 *   determinística e as operações são idempotentes (aplicar 2x = aplicar
 *   1x), duas pessoas podem digitar ao mesmo tempo, receber as operações
 *   em ordens diferentes e mesmo assim terminar com o MESMO texto.
 *   Isso se chama convergência — é o coração de um CRDT.
 *
 * Este arquivo roda igual no servidor (Node) e no navegador, pra regra de
 * ordenação ser literalmente o mesmo código dos dois lados.
 */
(function (global) {
  function createState() {
    return {
      nodes: new Map(),          // id -> nó
      pendingDeletes: new Set(), // deletes que chegaram antes do insert
      clock: 0,                  // relógio de Lamport: maior contador já visto
    };
  }

  function nodeId(site, counter) { return site + ':' + counter; }

  // Aplica um insert. Idempotente: se o nó já existe, não faz nada.
  function applyInsert(state, node) {
    if (!node || typeof node.id !== 'string' || typeof node.ch !== 'string') return false;
    if (state.nodes.has(node.id)) return false;
    const copy = {
      id: node.id,
      site: node.site,
      counter: node.counter,
      parent: node.parent || null,
      ch: node.ch,
      deleted: state.pendingDeletes.has(node.id) || !!node.deleted,
    };
    state.nodes.set(copy.id, copy);
    if (copy.counter > state.clock) state.clock = copy.counter;
    return true;
  }

  // Aplica um delete (marca o túmulo). Se o nó ainda não chegou, guarda
  // o pedido e aplica quando o insert aparecer.
  function applyDelete(state, id) {
    const node = state.nodes.get(id);
    if (!node) { state.pendingDeletes.add(id); return false; }
    if (node.deleted) return false;
    node.deleted = true;
    return true;
  }

  // Filhos de um pai, na ordem determinística: contador maior primeiro
  // (quem escreveu por último "empurra" os irmãos mais antigos pra frente,
  // que é o comportamento esperado ao inserir no meio de um texto),
  // desempate pelo site em ordem decrescente.
  function compareSiblings(a, b) {
    if (a.counter !== b.counter) return b.counter - a.counter;
    if (a.site === b.site) return 0;
    return a.site < b.site ? 1 : -1;
  }

  // Lista todos os nós na ordem do documento (incluindo apagados).
  // Nós cujo pai ainda não chegou ficam de fora até o pai aparecer —
  // quando ele chega, a subárvore inteira entra no lugar certo sozinha.
  function orderedNodes(state) {
    const children = new Map(); // parentId -> [nós]
    for (const node of state.nodes.values()) {
      const key = node.parent || '__root__';
      if (!children.has(key)) children.set(key, []);
      children.get(key).push(node);
    }
    for (const list of children.values()) list.sort(compareSiblings);

    const out = [];
    const visited = new Set();
    // DFS iterativa: nó, depois os filhos dele, depois os irmãos.
    const stack = (children.get('__root__') || []).slice().reverse();
    while (stack.length) {
      const node = stack.pop();
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      out.push(node);
      const kids = children.get(node.id) || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }

  function visibleNodes(state) {
    return orderedNodes(state).filter((n) => !n.deleted);
  }

  function text(state) {
    return visibleNodes(state).map((n) => n.ch).join('');
  }

  /*
   * Cria os nós de uma inserção de texto na posição `index` (em caracteres
   * visíveis). Cada caractere novo é filho do anterior, formando uma
   * corrente — assim uma palavra digitada de uma vez nunca se mistura
   * letra a letra com a palavra que outra pessoa digitou ao mesmo tempo
   * no mesmo lugar.
   */
  function makeInserts(state, site, index, str) {
    const visible = visibleNodes(state);
    let parent = index > 0 ? visible[Math.min(index, visible.length) - 1].id : null;
    const nodes = [];
    for (const ch of Array.from(str)) {
      state.clock += 1;
      const node = {
        id: nodeId(site, state.clock),
        site,
        counter: state.clock,
        parent,
        ch,
        deleted: false,
      };
      nodes.push(node);
      parent = node.id;
    }
    return nodes;
  }

  // IDs dos caracteres visíveis no intervalo [start, end) — pra deletar.
  function idsInRange(state, start, end) {
    return visibleNodes(state).slice(start, end).map((n) => n.id);
  }

  function serialize(state) {
    return Array.from(state.nodes.values());
  }

  function deserialize(nodes) {
    const state = createState();
    for (const node of nodes || []) applyInsert(state, node);
    return state;
  }

  /*
   * Diff simples por prefixo/sufixo comuns entre o texto antigo e o novo
   * (o que um textarea produz a cada tecla). Retorna o trecho removido e
   * o trecho inserido. Trabalha em code points pra não quebrar emoji.
   */
  function diffText(oldStr, newStr) {
    const a = Array.from(oldStr);
    const b = Array.from(newStr);
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    return {
      start,
      removed: endA - start,
      inserted: b.slice(start, endB).join(''),
    };
  }

  const api = {
    createState, applyInsert, applyDelete, orderedNodes, visibleNodes,
    text, makeInserts, idsInRange, serialize, deserialize, diffText, nodeId,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.CRDT = api;
})(typeof window !== 'undefined' ? window : globalThis);
